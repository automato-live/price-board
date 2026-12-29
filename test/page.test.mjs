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
  for (const u of external) assert.ok(/venice\.ai|openrouter\.ai|antseedstats\.com|surplusintelligence\.ai/.test(u), `only source links, saw ${u}`);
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
          return ['name', 'vin', 'vout', 'oin', 'oout', 'ain', 'aout', 'sin', 'sout', 'spot', 'sellers', 'cheap', 'gap'].map((k) => {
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

const SURPLUS_ROW = {
  id: 'gemini-4-carbon', name: 'Google: Gemini 4 Carbon',
  reference: { provider: 'venice', input: 5, output: 25, blend: 10 },
  lowest: { provider: 'venice', input: 5, output: 25, blend: 10 },
  providers: 1,
  spot: { input: 4, output: 20, blend: 8, sellers: 12, healthy_sellers: 9, live_discount_pct: 20, median_live_discount_pct: 15, side: 'trusted', spot_market: true },
};

const BOARD = {
  fetched_at: '2026-12-28T06:00:00.000Z',
  cache_seconds: 600,
  blend_basis: 'blended = 0.75 x input + 0.25 x output, USD per 1M tokens',
  counts: { venice_text_priced: 150, openrouter_priced: 300, matched_openrouter: 66, antseed_models: 400, matched_antseed: 30, matched_surplus: 22, matched_any: 80, free_rows: 2, paid_rows: 148 },
  errors: {},
  source: { venice: { url: 'https://api.venice.ai/api/v1/models' } },
  diem: { supply: 37694.51, staked: 29594.09, share_pct: 78.51, fetched_at: '2026-12-28T06:00:00.000Z', rpc: 'mainnet.base.org', rpcs_tried: 1 },
  antseed: { ok: true, sellers: 108, buyers_24h: 444, settled_24h_usd: '12323.80', models: 400, models_matched: 30, free_models: 1, listings_read: 1000, listings_total: 1414, partial: true, source: 'antseedstats.com/api/v1/prices?trusted=true', fetched_at: '2026-12-28T06:00:00.000Z', as_of_block: 76226966 },
  surplus: { ok: true, prices_ok: true, markets_ok: true, reference_models: 120, markets: 60, models_matched: 22, spot_matched: 14, source: 'Surplus Intelligence: api.surplusintelligence.ai/v1/prices and /api/markets', fetched_at: '2026-12-28T06:00:00.000Z' },
  rows: [
    { slug: 'gemini-4-carbon', key: 'gemini4carbon', name: 'Gemini 4 Carbon', matched: true, venice: { id: 'gemini-4-carbon', input: 5, output: 25, blend: 10 }, openrouter: { id: 'google/gemini-4-carbon', input: 4, output: 20, blend: 8 }, antseed: null, surplus: SURPLUS_ROW, cheapest: { source: 'openrouter', blend: 8 }, priciest: { source: 'venice', blend: 10 }, gap_pct: 20, vs_openrouter: { cheaper: 'openrouter', gap_pct: 20, venice_blend: 10, openrouter_blend: 8 } },
    { slug: 'z-ai-glm-5-3', key: 'zaiglm53', name: 'GLM 5.3', matched: true, venice: { id: 'z-ai-glm-5-3', input: 1.75, output: 5.5, blend: 2.6875 }, openrouter: { id: 'z-ai/glm-5.3', input: 1.75, output: 5.5, blend: 2.6875 }, antseed: { input: 0.2, output: 0.6, blend: 0.3, seller: 'HallPass', sellers: 5, listings: 7, paid: true, free: false }, surplus: { id: 'z-ai-glm-5.3', name: 'Z.AI: GLM 5.3', reference: { provider: 'venice', input: 1.75, output: 5.5, blend: 2.6875 }, lowest: { provider: 'openrouter', input: 1.75, output: 5.5, blend: 2.6875 }, providers: 2, spot: { input: 0.5, output: 2, blend: 0.875, sellers: 40, healthy_sellers: 38, live_discount_pct: 70.5, median_live_discount_pct: 60, side: 'trusted', spot_market: true } }, cheapest: { source: 'antseed', blend: 0.3 }, priciest: { source: 'venice', blend: 2.6875 }, gap_pct: 88.8, vs_openrouter: { cheaper: 'venice', gap_pct: 0, venice_blend: 2.6875, openrouter_blend: 2.6875 } },
    { slug: 'venice-uncensored-1-2', key: 'veniceuncensored12', name: 'Venice Uncensored', matched: false, venice: { id: 'venice-uncensored-1-2', input: 0.5, output: 2, blend: 0.875 }, openrouter: null, antseed: null, surplus: null, cheapest: { source: 'venice', blend: 0.875 }, priciest: null, gap_pct: null, vs_openrouter: null },
    { slug: 'free-giveaway-model', key: 'freegiveawaymodel', name: 'free-giveaway-model', matched: true, free: true, free_only: true, venice: null, openrouter: null, antseed: { input: 0, output: 0, blend: 0, seller: 'FreeOnly', sellers: 1, listings: 1, paid: false, free_listings: 1, free_seller: 'FreeOnly' }, surplus: null, cheapest: null, priciest: null, gap_pct: null, vs_openrouter: null },
  ],
  free_rows: [
    { slug: 'free-giveaway-model', key: 'freegiveawaymodel', name: 'free-giveaway-model', matched: true, free: true, free_only: true, venice: null, openrouter: null, antseed: { input: 0, output: 0, blend: 0, seller: 'FreeOnly', sellers: 1, listings: 1, paid: false, free_listings: 1, free_seller: 'FreeOnly' }, surplus: null, cheapest: null, priciest: null, gap_pct: null, vs_openrouter: null },
  ],
  cheapest: [
    { rank: 1, slug: 'z-ai-glm-5-3', name: 'GLM 5.3', source: 'antseed', input: 0.2, output: 0.6, blend: 0.3, venice: { input: 1.75, output: 5.5 }, openrouter: { input: 1.75, output: 5.5 }, antseed: { input: 0.2, output: 0.6, seller: 'HallPass' } },
    { rank: 2, slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', source: 'surplus', spot: true, input: 4, output: 20, blend: 8, venice: { input: 5, output: 25 }, openrouter: { input: 4, output: 20 }, antseed: null, surplus: { reference: { input: 5, output: 25 }, lowest: { input: 5, output: 25, provider: 'venice' }, spot: { input: 4, output: 20, sellers: 12, live_discount_pct: 20 } } },
  ],
  changes: {
    prices: [{ slug: 'z-ai-glm-5-3', source: 'antseed', field: 'input', from: 0.25, to: 0.2, pct: -20, dir: 'down' }],
    added: ['openai-gpt-6-astra (antseed)'], removed: [],
    diem: { supply_from: 37694.5, supply_to: 37694.51, supply_delta: 0.01, staked_from: 29594.1, staked_to: 29594.09, staked_delta: -0.01, share_pct_to: 78.51 },
    antseed: { sellers_from: 100, sellers_to: 108, sellers_delta: 8, models_from: 25, models_to: 30 },
  },
  changes_against: '2026-12-27',
  snapshot_days: ['2026-12-27', '2026-12-28'],
  diem_series: [
    { day: '2026-12-27', supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    { day: '2026-12-28', supply: 37694.51, staked: 29594.09, share_pct: 78.51 },
  ],
  antseed_series: [
    { day: '2026-12-27', sellers: 100, settled_24h_usd: 11000, models: 25 },
    { day: '2026-12-28', sellers: 108, settled_24h_usd: 12323.8, models: 30 },
  ],
  sparks: { days: ['2026-12-27', '2026-12-28'], by_slug: { 'gemini-4-carbon': [9.2, 8], 'z-ai-glm-5-3': [0.32, 0.3] } },
  stats: {
    pricing: {
      biggest_gaps: [
        { rank: 1, slug: 'z-ai-glm-5-3', name: 'GLM 5.3', gap_pct: 88.8, times: 9, cheapest: { source: 'antseed', input: 0.2, output: 0.6, blend: 0.3, spot: false }, priciest: { source: 'venice', input: 1.75, output: 5.5, blend: 2.6875, spot: false } },
        { rank: 2, slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', gap_pct: 20, times: 1.3, cheapest: { source: 'openrouter', input: 4, output: 20, blend: 8, spot: false }, priciest: { source: 'venice', input: 5, output: 25, blend: 10, spot: false } },
      ],
      source_wins: { venice: 0, openrouter: 1, antseed: 1, surplus: 0, total: 2, share_pct: { venice: 0, openrouter: 50, antseed: 50, surplus: 0 }, gap_rows: 2, median_gap_pct: 54.4 },
    },
    diem: { unavailable: false, trend: { points: 2, from_day: '2026-12-27', to_day: '2026-12-28', staked_delta: -0.01, days: [] } },
    antseed: { ok: true, sales_summary: { sellers: 108, sellers_24h: 86, buyers_24h: 444, settles_24h: 17877, settled_24h_usd: 12323.8, settled_7d_usd: 156701.72, settled_30d_usd: 419627.01, settled_lifetime_usd: 869493.03, settles_lifetime: 1327158, saved_vs_openrouter_usd: 468197.94, diem_stakers: 77, models_paid_24h: 331 }, top_sellers: [{ name: 'GesundAI', revenue_24h_usd: 6703.33, revenue_7d_usd: 87972.57, revenue_usd: 227781.38, models: 7, reputation: 100, organic: true, live: true, share_24h_pct: 54.4 }] },
    surplus: { ok: true, stats: { markets: 60, with_ask: 55, median_live_discount_pct: 31, max_live_discount_pct: 97.7, median_sellers: 12, top_discount: [{ slug: 'openai-gpt-oss-120b', live_discount_pct: 97.7, sellers: 105, ask: { blend: 0.1275 } }] } },
    cache_savings: {
      pairs: 4, models: 2, median_saved_pct: 95, max_saved_pct: 95.8,
      by_source: { venice: { pairs: 2, models: 2, median_saved_pct: 95, max_saved_pct: 95.8 }, openrouter: { pairs: 2, models: 2, median_saved_pct: 95, max_saved_pct: 95 } },
      top: [
        { slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', source: 'venice', input: 5, cache: 0.21, saved_pct: 95.8 },
        { slug: 'z-ai-glm-5-3', name: 'GLM 5.3', source: 'openrouter', input: 1.75, cache: 0.0875, saved_pct: 95 },
      ],
      note: 'cached input vs fresh input',
    },
  },
};

const run = async (board, modelResp, watchResp) => {
  const dom = makeDom();
  const calls = [];
  const store = new Map();
  const prev = { document: globalThis.document, fetch: globalThis.fetch, location: globalThis.location, localStorage: globalThis.localStorage };
  globalThis.document = dom.document;
  globalThis.location = { origin: 'https://app-price-board.example' };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  globalThis.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/board')) return new Response(JSON.stringify(board), { status: 200 });
    if (url.includes('/api/model')) return new Response(JSON.stringify(modelResp), { status: 200 });
    if (url.includes('/api/watchlist')) {
      const slugs = decodeURIComponent(url.split('slugs=')[1] || '').split(',').filter(Boolean);
      const rows = board.rows.filter((r) => slugs.includes(r.slug));
      const missing = slugs.filter((s) => !rows.some((r) => r.slug === s));
      return new Response(JSON.stringify(watchResp ?? { fetched_at: board.fetched_at, requested: slugs.length, rows, missing }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'nope' }), { status: 404 });
  };
  new Function(js)();
  await new Promise((r) => setTimeout(r, 60));
  // listeners call the page's own $() later, so the shim stays installed until the test is done
  return { els: dom.els, calls, store, get: (id) => dom.els.get(id), restore: () => { globalThis.document = prev.document; globalThis.fetch = prev.fetch; globalThis.location = prev.location; globalThis.localStorage = prev.localStorage; } };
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
  assert.equal((get('tbody').innerHTML.match(/<tr/g) || []).length, 3, 'the 3 priced rows; the free row is in its own section');
  assert.ok(get('tbody').innerHTML.includes('google/gemini-4-carbon') === false, 'ids are not in the table cells');
  assert.ok(get('table-note').textContent.includes('Showing 3 of 4 rows'));
  assert.ok(get('table-note').textContent.includes('free listings are in their own section'));
  // every row links to its model page
  assert.ok(get('tbody').innerHTML.includes('href="/m/gemini-4-carbon"'), 'row name links to /m/<slug>');
  // surplus columns are present: reference 5/25 and spot 4/20 with sellers
  assert.ok(get('tbody').innerHTML.includes('$5') && get('tbody').innerHTML.includes('$25'), 'surplus reference in/out shown');
  assert.ok(get('tbody').innerHTML.includes('$4 / $20'), 'surplus spot in/out shown');
  assert.ok(get('tbody').innerHTML.includes('12'), 'spot sellers shown');
  assert.ok(get('tbody').innerHTML.includes('-20%'), 'live discount shown');
  assert.ok(get('model-panel').innerHTML.includes('<svg'), 'inline SVG chart');
  assert.ok(get('model-panel').innerHTML.includes('<polyline'), 'chart draws a line with 2 days');
  assert.ok(get('model-panel').innerHTML.includes('Surplus spot ask'), 'the model panel shows the spot ask');
  assert.ok(get('model-panel').innerHTML.includes('href="/m/z-ai-glm-5-3"'), 'model panel links to the full page');
  assert.ok(get('diem-panel').innerHTML.includes('78.51'));
  assert.ok(get('antseed-panel').innerHTML.includes('12,323.80'), 'settled 24h shown with cents');
  assert.ok(get('antseed-panel').innerHTML.includes('partial'), 'a partial listings read says so');
  assert.ok(get('surplus-panel').innerHTML.includes('120'), 'surplus reference model count');
  assert.ok(get('surplus-panel').innerHTML.includes('spot market'), 'the spot-market caveat is on the page');
  assert.ok(get('foot-src').textContent.includes('2026-12-28 06:00 UTC'));
  assert.ok(get('foot-src').textContent.includes('Surplus:'));
  // the free section lists the free row, out of the priced table
  assert.ok(get('free-panel').innerHTML.includes('free-giveaway-model'));
  assert.ok(get('free-panel').innerHTML.includes('FreeOnly'));
  assert.ok(get('free-panel').innerHTML.includes('Kept out of cheapest'));
  // the cheapest list marks the surplus spot ask
  assert.ok(get('cheap-list').innerHTML.includes('spot'), 'the spot ask is marked in the cheapest list');
});

await test('v3: on-chain stats sections, sparklines and the new cards render', async () => {
  const model = { fetched_at: BOARD.fetched_at, model: BOARD.rows[1], history: [] };
  const { get } = await run(BOARD, model);
  // biggest price gaps
  assert.ok(get('gaps-panel').innerHTML.includes('GLM 5.3'), 'biggest gaps list names the model');
  assert.ok(get('gaps-panel').innerHTML.includes('88.8%'), 'and its gap');
  assert.ok(get('gaps-panel').innerHTML.includes('gapbar'), 'with a bar');
  assert.ok(get('gaps-panel').innerHTML.includes('antseed') && get('gaps-panel').innerHTML.includes('venice'), 'both sides of the gap');
  // where it is cheapest
  assert.ok(get('wins-panel').innerHTML.includes('winbar'), 'source wins bars');
  assert.ok(get('wins-panel').innerHTML.includes('50%'), 'share of models');
  assert.equal(get('c-wins').textContent, '0 / 1 / 1 / 0');
  assert.ok(get('c-wins-n').innerHTML.includes('venice') && get('c-wins-n').innerHTML.includes('antseed'));
  // the antseed, cheapest and wins cards
  assert.ok(get('c-antseed').textContent.includes('12,323.80'), 'antseed 24h settled card');
  assert.ok(get('c-antseed-n').textContent.includes('108 sellers'), 'seller count on the card');
  assert.ok(get('c-cheapest').textContent.includes('$0.3'), 'cheapest card price');
  assert.ok(get('c-cheapest-n').innerHTML.includes('GLM 5.3'));
  // sparklines
  assert.ok(get('c-diem-spark').innerHTML.includes('<svg') && get('c-diem-spark').innerHTML.includes('<polyline'), 'DIEM staked sparkline');
  assert.ok(get('c-antseed-spark').innerHTML.includes('<svg'), 'AntSeed settled sparkline');
  assert.ok(get('tbody').innerHTML.includes('sparkline'), 'a sparkline cell in the table');
  assert.ok(get('diem-panel').innerHTML.includes('sharebar') && get('diem-panel').innerHTML.includes('<svg'), 'DIEM share bar + trend sparkline');
  // top sellers and the richer antseed / surplus panels
  assert.ok(get('sellers-panel').innerHTML.includes('GesundAI') && get('sellers-panel').innerHTML.includes('54.4%'), 'top sellers by 24h revenue with share');
  assert.ok(get('antseed-panel').innerHTML.includes('17877'), 'settles 24h');
  assert.ok(get('antseed-panel').innerHTML.includes('869,493.03'), 'lifetime settled');
  assert.ok(get('surplus-panel').innerHTML.includes('Median live discount') && get('surplus-panel').innerHTML.includes('31%'), 'surplus live-market stats');
  assert.ok(get('surplus-panel').innerHTML.includes('openai-gpt-oss-120b'), 'deepest live discount model');
});

await test('v3: the new sections are honest when their read fails — no zeros', async () => {
  const b = JSON.parse(JSON.stringify(BOARD));
  b.diem = { unavailable: true, reason: 'HTTP 503', fetched_at: b.fetched_at };
  b.diem_series = [];
  b.antseed = { ok: false, error: 'HTTP 503', fetched_at: b.fetched_at, source: 'antseedstats.com/api/v1', top_sellers: null, summary: null };
  b.antseed_series = [];
  b.surplus = { ok: false, error: 'HTTP 503', fetched_at: b.fetched_at, source: 'Surplus Intelligence', stats: null };
  b.sparks = { days: [], by_slug: {} };
  b.cheapest = [];
  b.stats = { pricing: { source_wins: { venice: 0, openrouter: 0, antseed: 0, surplus: 0, total: 0 }, biggest_gaps: [] } };
  b.rows = [];
  const model = { fetched_at: b.fetched_at, model: b.rows[0], history: [] };
  const { get } = await run(b, model);
  assert.ok(get('c-antseed').textContent.includes('unavailable'));
  assert.ok(get('c-wins-n').textContent.includes('no matched model'));
  assert.ok(get('gaps-panel').innerHTML.includes('No matched model has two priced sources'), 'gaps panel explains an empty list');
  assert.ok(get('wins-panel').innerHTML.includes('No matched model has a priced source'), 'wins panel explains an empty list');
  assert.ok(get('sellers-panel').innerHTML.includes('empty, not zero'), 'sellers panel says unavailable, not zero');
  assert.ok(get('sellers-panel').innerHTML.includes('unavailable'));
  assert.ok(!/0\.00/.test(get('surplus-panel').innerHTML), 'no zero in a failed surplus panel');
  assert.equal(get('c-diem-spark').innerHTML, '', 'no sparkline for a failed DIEM read');
  assert.equal(get('c-antseed-spark').innerHTML, '', 'no sparkline for a failed AntSeed read');
  assert.ok(get('diem-panel').innerHTML.includes('unavailable') && !get('diem-panel').innerHTML.includes('sharebar'), 'no share bar for a failed DIEM read');
});

await test('the watchlist panel is backed by /api/watchlist and localStorage', async () => {
  const model = { fetched_at: BOARD.fetched_at, model: BOARD.rows[0], history: [] };
  const { get, calls, store } = await run(BOARD, model);
  assert.ok(get('watch-panel').innerHTML.includes('No models on your watchlist yet'), 'empty state before any star');
  assert.ok(!calls.some((c) => c.includes('/api/watchlist')), 'no watchlist call when empty');
  // simulate a stored watchlist and boot again
  const r2 = await run(BOARD, model);
  r2.restore();
  const { get: get2, calls: calls2 } = await (async () => {
    const dom = makeDom();
    const calls2 = [];
    const store2 = new Map([['pb-watchlist', JSON.stringify(['gemini-4-carbon', 'nope'])]]);
    const prev = { document: globalThis.document, fetch: globalThis.fetch, location: globalThis.location, localStorage: globalThis.localStorage };
    globalThis.document = dom.document;
    globalThis.location = { origin: 'https://app-price-board.example' };
    globalThis.localStorage = { getItem: (k) => (store2.has(k) ? store2.get(k) : null), setItem: (k, v) => store2.set(k, String(v)), removeItem: (k) => store2.delete(k) };
    globalThis.fetch = async (url) => {
      calls2.push(url);
      if (url.endsWith('/api/board')) return new Response(JSON.stringify(BOARD), { status: 200 });
      if (url.includes('/api/model')) return new Response(JSON.stringify(model), { status: 200 });
      if (url.includes('/api/watchlist')) {
        const slugs = decodeURIComponent(url.split('slugs=')[1] || '').split(',').filter(Boolean);
        const rows = BOARD.rows.filter((r) => slugs.includes(r.slug));
        const missing = slugs.filter((s) => !rows.some((r) => r.slug === s));
        return new Response(JSON.stringify({ fetched_at: BOARD.fetched_at, requested: slugs.length, rows, missing }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'nope' }), { status: 404 });
    };
    new Function(js)();
    await new Promise((r) => setTimeout(r, 60));
    globalThis.document = prev.document; globalThis.fetch = prev.fetch; globalThis.location = prev.location; globalThis.localStorage = prev.localStorage;
    return { get: (id) => dom.els.get(id), calls: calls2 };
  })();
  assert.ok(calls2.some((c) => c.includes('/api/watchlist?slugs=')), 'the watchlist panel calls /api/watchlist');
  assert.ok(calls2.some((c) => c.includes('gemini-4-carbon') && c.includes('nope')), 'it sends the stored slugs');
  assert.ok(get2('watch-panel').innerHTML.includes('Gemini 4 Carbon'), 'the watched model is shown');
  assert.ok(get2('watch-panel').innerHTML.includes('Surplus spot'), 'with its surplus spot column');
  assert.ok(get2('watch-panel').innerHTML.includes('Not on the board today: nope'), 'missing slugs are named, not dropped silently');
  assert.ok(get2('watch-panel').innerHTML.includes('href="/m/gemini-4-carbon"'), 'links to the model page');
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
  assert.ok(get('model-panel').innerHTML.includes('no snapshot holds this model yet'), 'empty history state');
});

await test('a stale DIEM read shows its last-good time and a stale pill, never a zero', async () => {
  const b = JSON.parse(JSON.stringify(BOARD));
  b.diem = { supply: 37694.51, staked: 29594.09, share_pct: 78.51, stale: true, read_at: '2026-12-27T22:00:00.000Z', fetched_at: b.fetched_at, reason: 'all 5 RPCs failed' };
  const model = { fetched_at: b.fetched_at, model: b.rows[0], history: [] };
  const { get } = await run(b, model);
  assert.ok(get('c-diem-n').innerHTML.includes('stale'), 'card says stale');
  assert.ok(get('c-diem-n').innerHTML.includes('2026-12-27 22:00 UTC'), 'card shows the last-good read time');
  assert.ok(get('diem-panel').innerHTML.includes('stale'));
  assert.ok(get('diem-panel').innerHTML.includes('last good read'));
  assert.ok(get('diem-panel').innerHTML.includes('2026-12-27 22:00 UTC'));
  assert.ok(get('diem-panel').innerHTML.includes('29594.09'), 'the last good number is shown, not 0');
  assert.ok(get('foot-src').textContent.includes('stale'));
});

await test('a failed Surplus read says unavailable, never zero; the rest of the board still serves', async () => {
  const b = JSON.parse(JSON.stringify(BOARD));
  b.surplus = { ok: false, error: 'HTTP 503', fetched_at: b.fetched_at, source: 'Surplus Intelligence', reference_models: 0, markets: 0, models_matched: 0, spot_matched: 0 };
  b.errors = { surplus: 'HTTP 503' };
  b.rows.forEach((r) => { r.surplus = null; });
  const model = { fetched_at: b.fetched_at, model: b.rows[0], history: [] };
  const { get } = await run(b, model);
  assert.ok(get('surplus-panel').innerHTML.includes('unavailable'));
  assert.ok(get('surplus-panel').innerHTML.includes('empty, not zero'));
  assert.ok(!/0\.00/.test(get('surplus-panel').innerHTML), 'no zero shown for a failed read');
  assert.ok(get('stamp').innerHTML.includes('read failed') && get('stamp').innerHTML.includes('surplus'));
  assert.ok(get('tbody').innerHTML.includes('Gemini 4 Carbon'), 'the other sources still render');
  assert.ok(get('foot-src').textContent.includes('Surplus: unavailable'));
  assert.ok(get('surplus-panel').innerHTML.includes('—'), 'missing counts show an em dash, not 0');
});

await test('v3: the prompt-cache savings panel shows the read numbers, and says so honestly when none exist', async () => {
  const model = { fetched_at: BOARD.fetched_at, model: BOARD.rows[0], history: [] };
  const { get } = await run(BOARD, model);
  const html = get('cache-panel').innerHTML;
  assert.ok(html.includes('Prompt-cache savings'), 'panel title');
  assert.ok(html.includes('95%'), 'median saved % shown');
  assert.ok(html.includes('95.8%'), 'deepest discount shown');
  assert.ok(html.includes('4 across 2 models'), 'pair and model counts shown');
  assert.ok(html.includes('Gemini 4 Carbon') && html.includes('cached') && html.includes('vs fresh'), 'top model with cached vs fresh price');
  assert.ok(html.includes('href="/m/gemini-4-carbon"'), 'models link to their page');
  assert.ok(html.includes('/card/cache.svg'), 'points to the cache card');

  const none = JSON.parse(JSON.stringify(BOARD));
  none.stats.cache_savings = { pairs: 0, models: 0, median_saved_pct: null, max_saved_pct: null, by_source: { venice: {}, openrouter: {} }, top: [], note: 'x' };
  const r2 = await run(none, model);
  const empty = r2.get('cache-panel').innerHTML;
  assert.ok(empty.includes('No source lists a prompt-cache price today'), 'empty state explained');
  assert.ok(!/0%/.test(empty) && !/NaN|null/.test(empty), 'no zero or NaN for an empty read');

  const missing = JSON.parse(JSON.stringify(BOARD));
  delete missing.stats.cache_savings;
  const r3 = await run(missing, model);
  const un = r3.get('cache-panel').innerHTML;
  assert.ok(un.includes('unavailable') && un.includes('Empty, not zero'), 'a missing stats read says unavailable, never 0');
});

await test('the free section explains an empty free list honestly', async () => {
  const b = JSON.parse(JSON.stringify(BOARD));
  b.free_rows = [];
  const model = { fetched_at: b.fetched_at, model: b.rows[0], history: [] };
  const { get } = await run(b, model);
  assert.ok(get('free-panel').innerHTML.includes('No free ($0) listing today'));
  assert.ok(get('free-panel').innerHTML.includes('Kept out') === false);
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

await test('v9: the board page matched card shows the split (all fresh / stale-flagged) when the read carries it', async () => {
  const b = JSON.parse(JSON.stringify(BOARD));
  b.counts.matched_total = 80;
  b.counts.matched_all_fresh = 78;
  b.counts.matched_with_stale_flagged = 2;
  const model = { fetched_at: b.fetched_at, model: b.rows[0], history: [] };
  const { get } = await run(b, model);
  assert.equal(get('c-models').textContent, 80, 'the matched total');
  assert.ok(get('c-models-n').textContent.includes('all fresh 78'), 'the all-fresh count is printed: ' + get('c-models-n').textContent);
  assert.ok(get('c-models-n').textContent.includes('stale-flagged 2'), 'and the stale-flagged count');
  // a read with no split (an older payload): no split text, never a 0
  const { get: get2 } = await run(BOARD, model);
  assert.ok(!get2('c-models-n').textContent.includes('all fresh'), 'no split text when the read carries none');
  assert.equal(get2('c-models').textContent, 80, 'falls back to matched_any');
});

console.log(`\n${passed} page tests passed${process.exitCode ? ' (with failures)' : ''}`);
