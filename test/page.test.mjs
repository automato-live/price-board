// node test/page.test.mjs — runs public/index.html's inline JS against a tiny DOM shim and a
// sample /api/board payload: checks the page renders the table, cheapest list, changes, chart,
// and that a failed DIEM or AntSeed read shows "unavailable", never zero. No network.

import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '../public/index.html'), 'utf8');

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n     ${e.stack || e.message}`);
    process.exitCode = 1;
  }
};

await test('one inline script, no external scripts or stylesheets, structural tags balance', () => {
  const scripts = [...html.matchAll(/<script[^>]*>/g)];
  assert.equal(scripts.length, 1, 'exactly one script tag');
  assert.ok(!/src=/.test(scripts[0][0]), 'the script is inline, nothing loaded from outside');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(html), 'no external stylesheet');
  assert.ok(html.includes('name="viewport"'), 'mobile viewport');
  for (const t of ['div', 'section', 'table', 'tbody', 'thead', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'p', 'h1', 'h2', 'h3', 'header', 'footer', 'pre', 'span', 'select']) {
    const open = (html.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (html.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} tags balance`);
  }
  const external = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => /^https?:/.test(u));
  for (const u of external) assert.ok(/venice\.ai|openrouter\.ai|antseedstats\.com/.test(u), `only source links, saw ${u}`);
});

const js = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');

function makeDom() {
  const els = new Map();
  const mk = (id) => ({
    id, innerHTML: '', textContent: '', className: '', value: '', style: {}, listeners: {},
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    querySelectorAll() { return []; },
    querySelector() { return { textContent: '' }; },
    getAttribute() { return null; },
    setAttribute() {},
  });
  return {
    els,
    document: {
      getElementById(id) { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); },
      querySelectorAll(sel) {
        if (sel === 'th[data-sort]') {
          return ['name', 'vin', 'vout', 'oin', 'oout', 'ain', 'aout', 'cheap', 'gap'].map((k) => {
            const e = mk('th-' + k);
            e.getAttribute = () => k;
            e.querySelector = () => ({ textContent: '' });
            return e;
          });
        }
        return [];
      },
    },
  };
}

const BOARD = {
  fetched_at: '2026-12-28T06:00:00.000Z',
  cache_seconds: 600,
  blend_basis: 'blended = 0.75 x input + 0.25 x output, USD per 1M tokens',
  counts: { venice_text_priced: 148, openrouter_priced: 300, matched_openrouter: 66, antseed_models: 400, matched_antseed: 30, matched_any: 80 },
  errors: {},
  source: { venice: { url: 'https://api.venice.ai/api/v1/models' } },
  diem: { supply: 37694.51, staked: 29594.09, share_pct: 78.51, fetched_at: '2026-12-28T06:00:00.000Z' },
  antseed: { ok: true, sellers: 108, buyers_24h: 444, settled_24h_usd: '12323.80', models: 400, models_matched: 30, listings_read: 1000, listings_total: 1414, partial: true, source: 'antseedstats.com/api/v1/prices?trusted=true', fetched_at: '2026-12-28T06:00:00.000Z', as_of_block: 76226966 },
  rows: [
    { slug: 'gemini-4-carbon', key: 'gemini4carbon', name: 'Gemini 4 Carbon', matched: true, venice: { id: 'gemini-4-carbon', input: 5, output: 25, blend: 10 }, openrouter: { id: 'google/gemini-4-carbon', input: 4, output: 20, blend: 8 }, antseed: null, cheapest: { source: 'openrouter', blend: 8 }, priciest: { source: 'venice', blend: 10 }, gap_pct: 20, vs_openrouter: { cheaper: 'openrouter', gap_pct: 20, venice_blend: 10, openrouter_blend: 8 } },
    { slug: 'z-ai-glm-5-3', key: 'zaiglm53', name: 'GLM 5.3', matched: true, venice: { id: 'z-ai-glm-5-3', input: 1.75, output: 5.5, blend: 2.6875 }, openrouter: { id: 'z-ai/glm-5.3', input: 1.75, output: 5.5, blend: 2.6875 }, antseed: { input: 0.2, output: 0.6, blend: 0.3, seller: 'HallPass', sellers: 5, listings: 7, free: false }, cheapest: { source: 'antseed', blend: 0.3 }, priciest: { source: 'venice', blend: 2.6875 }, gap_pct: 88.8, vs_openrouter: { cheaper: 'venice', gap_pct: 0, venice_blend: 2.6875, openrouter_blend: 2.6875 } },
    { slug: 'venice-uncensored-1-2', key: 'veniceuncensored12', name: 'Venice Uncensored', matched: false, venice: { id: 'venice-uncensored-1-2', input: 0.5, output: 2, blend: 0.875 }, openrouter: null, antseed: null, cheapest: { source: 'venice', blend: 0.875 }, priciest: null, gap_pct: null, vs_openrouter: null },
  ],
  cheapest: [
    { rank: 1, slug: 'z-ai-glm-5-3', name: 'GLM 5.3', source: 'antseed', input: 0.2, output: 0.6, blend: 0.3, venice: { input: 1.75, output: 5.5 }, openrouter: { input: 1.75, output: 5.5 }, antseed: { input: 0.2, output: 0.6, seller: 'HallPass' } },
    { rank: 2, slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', source: 'openrouter', input: 4, output: 20, blend: 8, venice: { input: 5, output: 25 }, openrouter: { input: 4, output: 20 }, antseed: null },
  ],
  changes: {
    prices: [{ slug: 'z-ai-glm-5-3', source: 'antseed', field: 'input', from: 0.25, to: 0.2, pct: -20, dir: 'down' }],
    added: ['openai-gpt-6-astra (antseed)'], removed: [],
    diem: { supply_from: 37694.5, supply_to: 37694.51, supply_delta: 0.01, staked_from: 29594.1, staked_to: 29594.09, staked_delta: -0.01, share_pct_to: 78.51 },
    antseed: { sellers_from: 100, sellers_to: 108, sellers_delta: 8, models_from: 25, models_to: 30 },
  },
  changes_against: '2026-12-27',
  snapshot_days: ['2026-12-27', '2026-12-28'],
};

const run = async (board, modelResp) => {
  const dom = makeDom();
  const calls = [];
  const prev = { document: globalThis.document, fetch: globalThis.fetch, location: globalThis.location };
  globalThis.document = dom.document;
  globalThis.location = { origin: 'https://app-price-board.example' };
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/board')) return new Response(JSON.stringify(board), { status: 200 });
    if (url.includes('/api/model')) return new Response(JSON.stringify(modelResp), { status: 200 });
    return new Response(JSON.stringify({ error: 'nope' }), { status: 404 });
  };
  new Function(js)();
  await new Promise((r) => setTimeout(r, 60));
  // listeners call the page's own $() later, so the shim stays installed until the test is done
  return { els: dom.els, calls, get: (id) => dom.els.get(id), restore: () => { globalThis.document = prev.document; globalThis.fetch = prev.fetch; globalThis.location = prev.location; } };
};

await test('the page renders the board: cards, cheapest list, changes, table, diem, antseed', async () => {
  const model = {
    fetched_at: BOARD.fetched_at,
    model: BOARD.rows[1],
    history: [
      { day: '2026-12-27', venice: { input: 1.75, output: 5.5, blend: 2.6875 }, openrouter: { input: 1.75, output: 5.5, blend: 2.6875 }, antseed: null },
      { day: '2026-12-28', venice: { input: 1.75, output: 5.5, blend: 2.6875 }, openrouter: { input: 1.75, output: 5.5, blend: 2.6875 }, antseed: { input: 0.2, output: 0.6, blend: 0.3 } },
    ],
  };
  const { get, calls } = await run(BOARD, model);
  assert.ok(calls.includes('/api/board'));
  assert.ok(calls.some((c) => c.includes('/api/model?slug=')), 'chart data fetched');
  assert.ok(get('stamp').innerHTML.includes('2026-12-28 06:00 UTC'), 'data as of stamp');
  assert.ok(get('stamp').innerHTML.includes('venice.ai'), 'source named in the stamp');
  assert.equal(get('c-models').textContent, 80);
  assert.ok(get('c-models-n').textContent.includes('66 on OpenRouter'));
  assert.equal(get('c-gap').textContent, '88.8%');
  assert.ok(get('c-gap-n').innerHTML.includes('GLM 5.3'), 'the gap card names the model: ' + get('c-gap-n').innerHTML);
  assert.ok(get('c-gap-n').innerHTML.includes('antseed') && get('c-gap-n').innerHTML.includes('venice'), 'and both sides of the gap');
  assert.equal(get('c-diem').textContent, '29594 / 37695');
  assert.ok(get('c-diem-n').textContent.includes('78.5% staked'));
  assert.equal((get('cheap-list').innerHTML.match(/<li/g) || []).length, 2);
  assert.ok(get('cheap-list').innerHTML.includes('HallPass'));
  assert.ok(get('changes').innerHTML.includes('0.25'), 'the antseed move is shown');
  assert.ok(get('changes').innerHTML.includes('2026-12-27'), 'compared against the earlier day');
  assert.equal((get('tbody').innerHTML.match(/<tr/g) || []).length, 3);
  assert.ok(get('tbody').innerHTML.includes('google/gemini-4-carbon') === false, 'ids are not in the table cells');
  assert.ok(get('table-note').textContent.includes('Showing 3 of 3 rows'));
  assert.ok(get('model-panel').innerHTML.includes('<svg'), 'inline SVG chart');
  assert.ok(get('model-panel').innerHTML.includes('<polyline'), 'chart draws a line with 2 days');
  assert.ok(get('diem-panel').innerHTML.includes('78.51'));
  assert.ok(get('antseed-panel').innerHTML.includes('12,323.80'), 'settled 24h shown with cents');
  assert.ok(get('antseed-panel').innerHTML.includes('partial'), 'a partial listings read says so');
  assert.ok(get('foot-src').textContent.includes('2026-12-28 06:00 UTC'));
});

await test('failed DIEM and AntSeed reads show unavailable, never zero; empty history is honest', async () => {
  const b = JSON.parse(JSON.stringify(BOARD));
  b.diem = { unavailable: true, reason: 'HTTP 503', fetched_at: b.fetched_at };
  b.antseed = { ok: false, error: 'HTTP 503', fetched_at: b.fetched_at, source: 'antseedstats.com/api/v1' };
  b.changes = { prices: [], added: [], removed: [], diem: null, antseed: null };
  b.changes_against = null;
  b.snapshot_days = ['2026-12-28'];
  b.cheapest = [];
  const model = { fetched_at: b.fetched_at, model: b.rows[0], history: [] };
  const { get } = await run(b, model);
  assert.equal(get('c-diem').textContent, 'unavailable');
  assert.ok(get('c-diem-n').textContent.includes('never zero'));
  assert.ok(get('diem-panel').innerHTML.includes('unavailable'));
  assert.ok(!/0\.00 DIEM/.test(get('diem-panel').innerHTML), 'no zero shown for a failed read');
  assert.ok(get('antseed-panel').innerHTML.includes('unavailable'));
  assert.ok(get('antseed-panel').innerHTML.includes('empty, not zero'));
  assert.ok(get('changes').innerHTML.includes('No earlier snapshot yet'));
  assert.ok(get('cheap-list').innerHTML.includes('No matched model'), 'empty cheapest list explained');
  assert.ok(get('model-panel').innerHTML.includes('History starts 12-28'), 'empty history state');
});

await test('search and sort run without throwing on the sample rows', async () => {
  const model = { fetched_at: BOARD.fetched_at, model: BOARD.rows[0], history: [] };
  const { get } = await run(BOARD, model);
  // fire the search listener directly
  const q = get('q');
  q.value = 'glm';
  (q.listeners.input || []).forEach((f) => f.call(q));
  assert.equal((get('tbody').innerHTML.match(/<tr/g) || []).length, 1);
  assert.ok(get('tbody').innerHTML.includes('GLM 5.3'));
  q.value = 'zzz-nothing';
  (q.listeners.input || []).forEach((f) => f.call(q));
  assert.ok(get('tbody').innerHTML.includes('No model matches'));
  q.value = '';
  (q.listeners.input || []).forEach((f) => f.call(q));
  const f = get('filter');
  f.value = 'matched';
  (f.listeners.change || []).forEach((fn) => fn.call(f));
  assert.equal((get('tbody').innerHTML.match(/<tr/g) || []).length, 2, 'unmatched row filtered out');
  f.value = 'cheaper-antseed';
  (f.listeners.change || []).forEach((fn) => fn.call(f));
  assert.equal((get('tbody').innerHTML.match(/<tr/g) || []).length, 1);
  assert.ok(get('tbody').innerHTML.includes('GLM 5.3'));
});

console.log(`\n${passed} page tests passed${process.exitCode ? ' (with failures)' : ''}`);
