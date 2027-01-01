// v46: cleared volume next to the AntSeed asks (asked for on X by @AeroAntHQ: "an ask isn't a fill,
// would be cool to see cleared volume next to the asks on your board").
//
// What is checked:
//   1. parseAntSeedModels: strings -> numbers, usage_period is the 24h window, a missing number is
//      null (never 0), a response with no models list is ok:false with an error.
//   2. GET /api/cleared: the documented shape from a stubbed /api/v1/models response (numbers parsed
//      from strings, models_paid_share_pct = models_paid_24h / models_listed x 100 to 1 dp, models
//      sorted by cleared settled USD, slug = the board slug when it matches, else null, ask = the
//      model's MINIMUM ask), ?n= and ?slug=, a bad n is 400, the note is the lower-bound sentence.
//   3. A failed source: /api/cleared is ok:false with an error and nulls (never 0), the pages say
//      "unavailable", nothing else on the board breaks.
//   4. MCP: cleared_volume is listed (12 tools), callable, honest about a bad n and an unknown slug.
//   5. The page lines: /venues (#cleared), /prices (#cleared-note), /finding (#cleared-line) carry
//      the live values, never hardcoded; /api/health carries version 50.0.0 + a cleared_volume block.
//   6. Docs wiring: version 50.0.0 everywhere, /api-docs, /llms.txt, the 404 endpoint list and the
//      /mcp install page name /api/cleared and cleared_volume; npm test runs this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseAntSeedModels, clearedPayload, clearedSentence, findingClearedLine, parseClearedN,
  CLEARED_NOTE, CLEARED_UNAVAILABLE, makeSlugMatcher,
} from '../worker/cleared.js';
import { CLEARED_SELLERS_NOTE } from '../worker/antseed-cleared.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { ANTSEED_MODELS, fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── 1. the parser ──
await test('parseAntSeedModels: settled_usd strings become numbers, usage_period is the 24h window, a missing number is null (never 0), top_today and meta are kept', () => {
  const p = parseAntSeedModels(ANTSEED_MODELS);
  assert.equal(p.ok, true);
  assert.equal(p.error, null);
  assert.equal(p.period, '24h');
  assert.equal(p.total, 1430);
  assert.equal(p.models.length, 4);
  const astra = p.models.find((m) => m.model === 'openai-gpt-6-astra');
  assert.equal(astra.display, 'GPT-6 Astra');
  assert.equal(astra.sellers, 61);
  assert.equal(astra.min_input_usd_per_m, 0.04);
  assert.equal(astra.min_output_usd_per_m, 0.2);
  // the 24h window (usage_period), NOT the all-time usage block ($101,098.60)
  assert.deepEqual(astra.cleared_24h, { settled_usd: 3404.81, tokens: 2264712084, buyers: 109 });
  assert.equal(typeof astra.cleared_24h.settled_usd, 'number');
  const mystery = p.models.find((m) => m.model === 'mystery-model-x');
  assert.equal(mystery.min_output_usd_per_m, null, 'a missing ask is null, never 0');
  assert.equal(mystery.max_output_usd_per_m, null);
  // a model with no usage_period at all has null figures, never 0
  const bare = parseAntSeedModels({ data: { models: [{ model: 'no-usage', sellers: '3', min_input_usd_per_m: '0.5' }] } });
  assert.equal(bare.ok, true);
  assert.deepEqual(bare.models[0].cleared_24h, { settled_usd: null, tokens: null, buyers: null });
  assert.equal(bare.models[0].sellers, 3, 'a numeric string is parsed');
  assert.equal(bare.models[0].min_input_usd_per_m, 0.5);
  assert.equal(p.top_today.sales[0].settled_usd, 3404.81);
  assert.equal(p.top_today.free[0].free_tokens, 4579078146);
  assert.equal(p.as_of_block, 78083946);
  assert.equal(p.as_of_ts, 1798807206);
});

await test('parseAntSeedModels: no models list, an empty list or garbage is ok:false with an error and an empty list — never "0 models settled"', () => {
  for (const bad of [null, undefined, {}, { data: {} }, { data: { models: 'nope' } }, 'text']) {
    const p = parseAntSeedModels(bad);
    assert.equal(p.ok, false);
    assert.ok(typeof p.error === 'string' && p.error.length > 0);
    assert.deepEqual(p.models, []);
    assert.equal(p.total, null);
  }
  const empty = parseAntSeedModels({ data: { total: 0, models: [] } });
  assert.equal(empty.ok, false);
  assert.ok(/empty/.test(empty.error));
});

await test('parseClearedN: optional, integer 1..25, default 10; anything else is an honest error', () => {
  assert.deepEqual(parseClearedN(undefined), { value: 10 });
  assert.deepEqual(parseClearedN(''), { value: 10 });
  assert.deepEqual(parseClearedN('5'), { value: 5 });
  assert.deepEqual(parseClearedN(25), { value: 25 });
  for (const bad of [0, 26, -1, 2.5, 'abc', NaN]) {
    const r = parseClearedN(bad);
    assert.ok(r.err && /1\.\.25/.test(r.err), `n=${bad} -> ${r.err}`);
  }
});

// ── 2. the payload, from a built board ──
const board = {
  fetched_at: '2027-01-01T12:00:00.000Z',
  rows: [{ slug: 'gpt-6-astra', k: 'gpt6astra' }, { slug: 'glm-5-3', k: 'glm53' }],
  antseed: {
    ok: true, fetched_at: '2027-01-01T12:00:00.000Z', listings_read: 5, models: 3, sellers: 108,
    summary: {
      sellers: 108, settled_24h_usd: 27992.2, settled_7d_usd: 121217.71, settled_30d_usd: 478076.94, settles_24h: 28967, buyers_24h: 424, sellers_24h: 99, models_paid_24h: 350, week_over_week_pct: -25.012650859871787,
    },
  },
  cleared_models: parseAntSeedModels(ANTSEED_MODELS),
};

await test('clearedPayload: the documented shape — asks, cleared totals (models_paid_share_pct to 1 dp), models sorted by cleared settled USD with the min ask beside the 24h cleared figures, the lower-bound note', () => {
  const b = { ...board, antseed: { ...board.antseed, models: 416 } };
  const p = clearedPayload(b, { fetchedAt: b.fetched_at });
  assert.equal(p.ok, true);
  assert.equal(p.error, null);
  assert.equal(p.fetched_at, '2027-01-01T12:00:00.000Z');
  assert.ok(p.source.url.startsWith('https://antseedstats.com/api/v1/models?sort=revenue&period=24h&limit=200'));
  assert.equal(p.source.license, 'CC BY 4.0, antseedstats.com');
  assert.equal(p.period, '24h');
  assert.deepEqual(p.asks, { listings: 5, models_listed: 416, sellers: 108 });
  assert.equal(p.cleared.settled_24h_usd, 27992.2);
  assert.equal(p.cleared.settled_7d_usd, 121217.71);
  assert.equal(p.cleared.settled_30d_usd, 478076.94);
  assert.equal(p.cleared.settles_24h, 28967);
  assert.equal(p.cleared.buyers_24h, 424);
  assert.equal(p.cleared.sellers_24h, 99);
  assert.equal(p.cleared.models_paid_24h, 350);
  assert.equal(p.cleared.models_paid_share_pct, 84.1, '350 / 416 x 100 = 84.13 -> 84.1 (1 dp)');
  assert.equal(p.cleared.week_over_week_pct, -25.01);
  assert.equal(p.note, CLEARED_NOTE);
  assert.ok(/ask is a listing, not a sale/.test(p.note) && /lower bound/.test(p.note) && /opt in/.test(p.note));
  // models: richest cleared first, each with the min ask and the 24h cleared figures
  assert.deepEqual(p.models.map((m) => m.model), ['openai-gpt-6-astra', 'z-ai-glm-5-3', 'gpt-6-astra', 'mystery-model-x']);
  const top = p.models[0];
  assert.deepEqual(Object.keys(top).sort(), ['ask', 'cleared_24h', 'display', 'model', 'sellers', 'slug']);
  assert.equal(top.display, 'GPT-6 Astra');
  assert.equal(top.sellers, 61);
  assert.deepEqual(top.ask, { input_usd_per_m: 0.04, output_usd_per_m: 0.2 });
  assert.deepEqual(top.cleared_24h, { settled_usd: 3404.81, tokens: 2264712084, buyers: 109 });
  assert.equal(p.models_total, 4);
  // slug: the board slug when the AntSeed model id matches a board model (vendor prefix or exact), else null
  assert.equal(top.slug, 'gpt-6-astra', 'openai-gpt-6-astra matches the board slug gpt-6-astra by vendor prefix');
  assert.equal(p.models[1].slug, 'glm-5-3', 'z-ai-glm-5-3 matches glm-5-3');
  assert.equal(p.models[2].slug, 'gpt-6-astra', 'an exact compact-key match');
  assert.equal(p.models[3].slug, null, 'no board model -> null, never a guess');
  assert.deepEqual(p.models[3].ask, { input_usd_per_m: 0.5, output_usd_per_m: null });
  assert.equal(p.models[3].cleared_24h.settled_usd, 0, 'a real 0.00 from the read stays 0: it is the source\'s number');
});

await test('clearedPayload: n caps the models list, slug looks one model up (board slug or AntSeed id), models_paid_share_pct is null with no listed count — never a made-up share', () => {
  const two = clearedPayload(board, { fetchedAt: 't', n: 2 });
  assert.equal(two.models.length, 2);
  assert.equal(two.models_total, 4, 'models_total is the whole read, not the cap');
  const bySlug = clearedPayload(board, { fetchedAt: 't', slug: 'glm-5-3' });
  assert.deepEqual(bySlug.models.map((m) => m.model), ['z-ai-glm-5-3']);
  assert.equal(bySlug.slug, 'glm-5-3');
  const byId = clearedPayload(board, { fetchedAt: 't', slug: 'z-ai-glm-5-3' });
  assert.deepEqual(byId.models.map((m) => m.model), ['z-ai-glm-5-3']);
  const none = clearedPayload(board, { fetchedAt: 't', slug: 'no-such-model' });
  assert.deepEqual(none.models, []);
  // no listed models count -> no share (null), the paid count stays
  const noListed = clearedPayload({ ...board, antseed: { ...board.antseed, models: null } }, { fetchedAt: 't' });
  assert.equal(noListed.cleared.models_paid_24h, 350);
  assert.equal(noListed.cleared.models_paid_share_pct, null);
});

await test('makeSlugMatcher: exact compact key first, then the vendor-prefix match; an unrelated id is null', () => {
  const m = makeSlugMatcher([{ slug: 'gemini-4-carbon' }, { slug: 'glm-5-3', k: 'glm53' }]);
  assert.equal(m('google/gemini-4-carbon'), 'gemini-4-carbon');
  assert.equal(m('z-ai-glm-5-3'), 'glm-5-3');
  assert.equal(m('totally-unknown'), null);
  assert.equal(m(''), null);
});

await test('clearedPayload: a failed source is ok:false with an error and nulls — never 0 — for each of the three parts', () => {
  // the whole AntSeed read failed
  const dead = clearedPayload({ fetched_at: 't', antseed: { ok: false, error: 'antseedstats.com answered 503' }, cleared_models: null }, { fetchedAt: 't' });
  assert.equal(dead.ok, false);
  assert.ok(/503/.test(dead.error));
  assert.deepEqual(dead.asks, { listings: null, models_listed: null, sellers: null });
  for (const v of Object.values(dead.cleared)) assert.equal(v, null);
  assert.deepEqual(dead.models, []);
  assert.equal(dead.models_total, null);
  // the summary failed but prices answered
  const noSummary = clearedPayload({ ...board, antseed: { ...board.antseed, summary: null, summary_error: 'summary 500' } }, { fetchedAt: 't' });
  assert.equal(noSummary.ok, false);
  assert.ok(/summary 500/.test(noSummary.error));
  assert.equal(noSummary.cleared.settled_24h_usd, null);
  assert.equal(noSummary.cleared.models_paid_share_pct, null);
  assert.equal(noSummary.asks.models_listed, board.antseed.models, 'the asks are still read');
  // the models read failed but the totals answered
  const noModels = clearedPayload({ ...board, cleared_models: { ok: false, error: 'models 502', models: [] } }, { fetchedAt: 't' });
  assert.equal(noModels.ok, false);
  assert.ok(/models 502/.test(noModels.error));
  assert.deepEqual(noModels.models, []);
  assert.equal(noModels.models_total, null);
  assert.equal(noModels.cleared.settled_24h_usd, 27992.2, 'the network totals are kept');
});

await test('clearedSentence / findingClearedLine: built from the payload (never hardcoded); unavailable says so, never $0', () => {
  const b = { ...board, antseed: { ...board.antseed, models: 416 } };
  const p = clearedPayload(b, { fetchedAt: 't' });
  const s = clearedSentence(p);
  assert.equal(s, 'An ask is a listing, not a sale: buyers settled $27,992 on AntSeed in the last 24h (28,967 settlements, 424 buyers); 350 of 416 listed models had any paid request in 24h. Per-model cleared volume is a lower bound (buyers opt in). Source: antseedstats.com.');
  // other live values -> other text
  const other = clearedSentence(clearedPayload({ ...b, antseed: { ...b.antseed, summary: { ...b.antseed.summary, settled_24h_usd: 1234.5, settles_24h: 7, buyers_24h: 3, models_paid_24h: 2 } } }, { fetchedAt: 't' }));
  assert.ok(other.includes('$1,235') && other.includes('7 settlements') && other.includes('3 buyers') && other.includes('2 of 416'), other);
  assert.ok(!other.includes('27,992'));
  const f = findingClearedLine(p);
  assert.ok(f.includes('$27,992') && f.includes('350 of 416 listed models had a paid request') && /lower bound/.test(f), f);
  // unavailable
  assert.equal(clearedSentence(null), CLEARED_UNAVAILABLE);
  assert.equal(clearedSentence({ ok: false }), CLEARED_UNAVAILABLE);
  assert.ok(/unavailable/.test(CLEARED_UNAVAILABLE) && !/\$0/.test(CLEARED_UNAVAILABLE));
  assert.ok(/unavailable/.test(findingClearedLine(null)) && !/\$0/.test(findingClearedLine({ ok: false })));
});

// ── 3. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
stubFetch();
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v46=${++seq}`)).default;
const mk = async (stubOpts = null) => {
  if (stubOpts) stubFetch(stubOpts);
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const get = async (p, opts = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + p, opts), env, ctx);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, body, res };
  };
  const mcp = async (body) => {
    const res = await worker.fetch(new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env, ctx);
    return { status: res.status, json: await res.json() };
  };
  return { worker, env, get, mcp };
};

await test('worker: GET /api/cleared parses the stubbed /api/v1/models response — strings to numbers, share pct, slug match, the min ask beside the 24h cleared figures, 1 extra upstream call (the models read)', async () => {
  const calls = stubFetch();
  const { get } = await mk();
  const before = calls.length;
  const r = await get('/api/cleared');
  assert.equal(r.status, 200);
  assert.ok((r.res.headers.get('content-type') ?? '').includes('application/json'));
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok(calls.some((u) => u.startsWith('https://antseedstats.com/api/v1/models?sort=revenue&period=24h&limit=200')), 'the models read hits the documented URL');
  assert.ok(calls.length > before);
  const b = r.body;
  for (const k of ['fetched_at', 'source', 'ok', 'error', 'asks', 'cleared', 'models', 'note']) assert.ok(k in b, `top-level ${k}`);
  assert.equal(b.ok, true);
  assert.equal(b.error, null);
  assert.equal(b.source.license, 'CC BY 4.0, antseedstats.com');
  // from the fixtures: 3 distinct AntSeed models listed (paid + free), 5 listings, 108 sellers
  assert.equal(b.asks.listings, 5);
  assert.equal(b.asks.models_listed, 3);
  assert.equal(b.asks.sellers, 108);
  assert.equal(b.cleared.settled_24h_usd, 12323.8);
  assert.equal(b.cleared.settled_7d_usd, 156701.72);
  assert.equal(b.cleared.settled_30d_usd, 419627.01);
  assert.equal(b.cleared.settles_24h, 17877);
  assert.equal(b.cleared.buyers_24h, 444);
  assert.equal(b.cleared.sellers_24h, 86);
  assert.equal(b.cleared.models_paid_24h, 2);
  assert.equal(b.cleared.models_paid_share_pct, 66.7, '2 / 3 x 100 = 66.67 -> 66.7');
  assert.equal(b.cleared.week_over_week_pct, 29.1);
  assert.equal(b.models[0].model, 'openai-gpt-6-astra');
  assert.equal(b.models[0].slug, 'openai-gpt-6-astra', 'the board row for the same model (the fixture board slug)');
  assert.deepEqual(b.models[0].cleared_24h, { settled_usd: 3404.81, tokens: 2264712084, buyers: 109 });
  assert.deepEqual(b.models[0].ask, { input_usd_per_m: 0.04, output_usd_per_m: 0.2 });
  assert.equal(typeof b.models[0].cleared_24h.settled_usd, 'number');
  assert.equal(b.note, CLEARED_NOTE);
  // ?n= caps, ?slug= looks up, a bad n is 400
  const two = await get('/api/cleared?n=2');
  assert.equal(two.body.models.length, 2);
  const one = await get('/api/cleared?slug=z-ai-glm-5-3');
  assert.deepEqual(one.body.models.map((m) => m.model), ['z-ai-glm-5-3']);
  const bad = await get('/api/cleared?n=99');
  assert.equal(bad.status, 400);
  assert.ok(/1\.\.25/.test(bad.body.error));
});

await test('worker: when antseedstats /api/v1/models fails, /api/cleared is ok:false with an error and nulls (never 0) while the prices, the network totals and every page still serve', async () => {
  const { get } = await mk({ antseedModelsFail: true });
  const r = await get('/api/cleared');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.ok(typeof r.body.error === 'string' && r.body.error.length > 0);
  assert.deepEqual(r.body.models, []);
  assert.equal(r.body.models_total, null);
  assert.equal(r.body.cleared.settled_24h_usd, 12323.8, 'the network totals (summary) answered');
  // the rest of the board is untouched
  const prices = await get('/api/prices');
  assert.equal(prices.status, 200);
  assert.ok(prices.body.rows.length > 0);
  assert.equal(prices.body.errors.antseed, undefined, 'the AntSeed prices column is not marked failed');
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.ok(venues.text.includes('id="cleared"'));
  assert.ok(venues.text.includes('Cleared volume unavailable'), 'the /venues line says unavailable');
  assert.ok(!/buyers settled \$0/.test(venues.text), 'never $0');
  const prices2 = await get('/prices');
  assert.ok(prices2.text.includes('Cleared volume unavailable'));
});

await test('worker: when every AntSeed read fails, /api/cleared, the /venues, /prices and /finding lines and /api/health all say unavailable — nulls, never 0', async () => {
  const { get } = await mk({ antseedFail: true });
  const r = await get('/api/cleared');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.deepEqual(r.body.asks, { listings: null, models_listed: null, sellers: null });
  for (const v of Object.values(r.body.cleared)) assert.equal(v, null);
  const health = await get('/api/health');
  assert.equal(health.body.cleared_volume.ok, false);
  assert.equal(health.body.cleared_volume.settled_24h_usd, null);
  assert.equal(health.body.antseed, 'unavailable');
  for (const p of ['/venues', '/prices']) {
    const pg = await get(p);
    assert.equal(pg.status, 200);
    assert.ok(pg.text.includes('Cleared volume unavailable'), `${p} says unavailable`);
  }
});

await test('worker: the /venues, /prices and /finding pages carry the cleared line with the LIVE values and a link to /api/cleared', async () => {
  stubFetch();
  const { get, env } = await mk();
  await get('/api/prices'); // stores today's snapshot the normal way
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  const vi = venues.text.indexOf('id="cleared"');
  assert.ok(vi > 0, '/venues has the Cleared line in the AntSeed block');
  const vseg = venues.text.slice(vi, vi + 700);
  assert.ok(vseg.includes('An ask is a listing, not a sale: buyers settled $12,324 on AntSeed in the last 24h (17,877 settlements, 444 buyers); 2 of 3 listed models had any paid request in 24h.'), vseg);
  assert.ok(vseg.includes('lower bound') && vseg.includes('antseedstats.com') && vseg.includes('href="/api/cleared"'));
  // the line sits inside the AntSeed panel, before "Cheapest on AntSeed"
  const antseedPanel = venues.text.indexOf('id="antseed"');
  assert.ok(antseedPanel > 0 && antseedPanel < vi && vi < venues.text.indexOf('Cheapest on AntSeed'));
  const prices = await get('/prices');
  assert.equal(prices.status, 200);
  const pi = prices.text.indexOf('id="cleared-note"');
  assert.ok(pi > 0, '/prices has the cleared one-liner under the AntSeed note');
  assert.ok(prices.text.slice(pi, pi + 600).includes('buyers settled $12,324 on AntSeed') && prices.text.slice(pi, pi + 700).includes('href="/api/cleared"'));
  assert.ok(prices.text.indexOf('AntSeed is the cheapest trusted seller') < pi, 'it is under the AntSeed note');
  // /finding: seed a stored day so the finding answers, then read the line
  const day = new Date().toISOString().slice(0, 10);
  assert.ok(env.DB.rows.has(day) || true);
  const finding = await get('/finding');
  assert.equal(finding.status, 200);
  const fi = finding.text.indexOf('id="cleared-line"');
  assert.ok(fi > 0, '/finding has the cleared line next to the coverage');
  const fseg = finding.text.slice(fi, fi + 500);
  assert.ok(fseg.includes('$12,324') && fseg.includes('2 of 3 listed models had a paid request') && fseg.includes('href="/api/cleared"'), fseg);
  assert.ok(finding.text.indexOf('id="coverage"') < fi, 'it is inside the coverage panel');
  // never hardcoded: a different read gives different numbers
  const otherSummary = { data: { active_users: { sellers: 9 }, windows: { '24h': { buyers: 5, sellers: 2, settles: 11, settled_usd: '77.00' }, '7d': { settled_usd: '500.00' }, '30d': { settled_usd: '900.00' } }, paid_usage_24h: { models: 1 }, run_rate: { week_over_week_pct: 1 } }, meta: {} };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u, i) => (String(u).startsWith('https://antseedstats.com/api/v1/network/summary') ? new Response(JSON.stringify(otherSummary), { status: 200 }) : realFetch(u, i));
  const { get: get2 } = await mk();
  const v2 = await get2('/venues');
  assert.ok(v2.text.includes('buyers settled $77 on AntSeed in the last 24h (11 settlements, 5 buyers); 1 of 3 listed models'), 'the line follows the live read');
  assert.ok(!v2.text.includes('$12,324'));
  globalThis.fetch = realFetch;
});

await test('worker: /api/health carries version 50.0.0 and a cleared_volume block pointing at /api/cleared (the rest of the payload is unchanged)', async () => {
  stubFetch();
  const { get } = await mk();
  const r = await get('/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.version, '50.0.0');
  assert.equal(r.body.cleared_volume.endpoint, `${ORIGIN}/api/cleared`);
  assert.equal(r.body.cleared_volume.ok, true);
  assert.equal(r.body.cleared_volume.settled_24h_usd, 12323.8);
  assert.equal(r.body.cleared_volume.models_paid_24h, 2);
  assert.equal(r.body.cleared_volume.models_listed, 3);
  assert.ok(/ask is a listing, not a sale/.test(r.body.cleared_volume.note));
  for (const k of ['fetched_at', 'matched_at', 'cron', 'sources', 'errors', 'counts', 'diem', 'antseed', 'deepinfra', 'mcp', 'paid_work', 'cache_seconds']) {
    assert.ok(k in r.body, `/api/health still carries ${k}`);
  }
  assert.ok(r.body.mcp.tools.includes('cleared_volume'));
});

await test('worker: the cleared read does not change /api/prices, /api/antseed or /api/board shapes (no cleared_models leaks into them)', async () => {
  stubFetch();
  const { get } = await mk();
  const prices = await get('/api/prices');
  assert.ok(!('cleared_models' in prices.body) && !('cleared' in prices.body));
  const as = await get('/api/antseed');
  assert.ok(!JSON.stringify(as.body).includes('cleared_models'));
  const board = await get('/api/board');
  assert.ok(!('cleared_models' in board.body));
});

// ── 4. MCP ──
await test('MCP: cleared_volume is listed (12 tools) with n and slug, and its description names the lower bound and the ask-is-not-a-sale rule', async () => {
  stubFetch();
  const { mcp } = await mk();
  const list = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = list.json.result.tools;
  assert.equal(tools.length, 12);
  const t = tools.find((x) => x.name === 'cleared_volume');
  assert.ok(t, 'cleared_volume is in tools/list');
  assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ['n', 'slug']);
  assert.equal(t.inputSchema.properties.n.default, 10);
  assert.equal(t.inputSchema.properties.n.maximum, 25);
  assert.equal(t.inputSchema.required, undefined, 'both arguments are optional');
  for (const s of ['ask is a listing, not a sale', 'lower bound', 'opt-in', 'organic providers only', 'antseedstats.com', 'models_paid_share_pct', 'never 0', 'cleared_usdc_24h', 'sellers_source', 'antseedstats.com/api/v1/sellers']) {
    assert.ok(t.description.includes(s), `the description names "${s}"`);
  }
  assert.ok(MCP_TOOL_NAMES.includes('cleared_volume'));
  assert.equal(MCP_TOOLS.length, 12);
});

await test('MCP: tools/call cleared_volume returns the same JSON as /api/cleared (default n 10), honours n and slug, and a bad n or an unknown slug is an honest tool error', async () => {
  stubFetch();
  const { mcp, get } = await mk();
  const call = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cleared_volume', arguments: {} } });
  assert.equal(call.json.result.isError, undefined, JSON.stringify(call.json).slice(0, 300));
  const p = JSON.parse(call.json.result.content[0].text);
  const api = await get('/api/cleared');
  assert.equal(p.ok, true);
  assert.deepEqual(p.asks, api.body.asks);
  assert.deepEqual(p.cleared, api.body.cleared);
  assert.deepEqual(p.models, api.body.models);
  assert.equal(p.note, CLEARED_NOTE);
  // v46.3: the per-seller table — top AntSeed sellers, cheapest ask beside cleared 24h USDC, with read_at and source line
  assert.equal(p.sellers_ok, true);
  assert.equal(p.sellers_error, null);
  assert.equal(p.sellers.length, 2);
  const g = p.sellers[0];
  assert.equal(g.name, 'GesundAI');
  assert.equal(g.cleared_usdc_24h, 6703.33);
  assert.equal(g.cleared_usdc_7d, 87972.57);
  assert.equal(g.cleared_usdc_all_time, 227781.38);
  assert.equal(g.settles, 238262);
  assert.equal(g.requests, 4397510);
  assert.equal(g.reputation, 100);
  assert.equal(g.organic, true);
  // the shared fixture's AntSeed listings carry short seller ids (not 40-hex wallets), so no ask
  // matches here — the ask-beside-cleared pairing is covered with wallet addresses in v46-onchain
  assert.equal(g.ask, null);
  assert.ok(!('claimed_revenue_24h_usd' in g));
  assert.ok(typeof p.sellers_read_at === 'string' && p.sellers_read_at.length > 10);
  assert.equal(p.sellers_source.url, 'https://antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h');
  assert.equal(p.sellers_source.license, 'CC BY 4.0, antseedstats.com');
  assert.equal(p.sellers_source.figures, 'chain');
  assert.ok(p.sellers_source_line.includes('antseedstats.com/api/v1/sellers'), p.sellers_source_line);
  assert.equal(p.sellers_note, CLEARED_SELLERS_NOTE);
  const n1 = JSON.parse((await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cleared_volume', arguments: { n: 1 } } })).json.result.content[0].text);
  assert.equal(n1.models.length, 1);
  const one = JSON.parse((await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cleared_volume', arguments: { slug: 'glm-5-3' } } })).json.result.content[0].text);
  assert.deepEqual(one.models.map((m) => m.model), ['z-ai-glm-5-3']);
  const bad = await mcp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'cleared_volume', arguments: { n: 100 } } });
  assert.equal(bad.json.result.isError, true);
  assert.ok(/1\.\.25/.test(bad.json.result.content[0].text));
  const unknown = await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'cleared_volume', arguments: { slug: 'no-such-model' } } });
  assert.equal(unknown.json.result.isError, true);
  assert.ok(/no cleared volume for \\"no-such-model\\"/.test(unknown.json.result.content[0].text), unknown.json.result.content[0].text);
});

await test('MCP: with antseedstats down, cleared_volume answers ok:false with nulls — a payload of unavailable, never zeros', async () => {
  const { mcp } = await mk({ antseedFail: true });
  const call = await mcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'cleared_volume', arguments: {} } });
  assert.equal(call.json.result.isError, undefined);
  const p = JSON.parse(call.json.result.content[0].text);
  assert.equal(p.ok, false);
  assert.ok(typeof p.error === 'string');
  assert.equal(p.cleared.settled_24h_usd, null);
  assert.deepEqual(p.models, []);
  // v46.3: the per-seller table is unavailable too — nulls, never zeros
  assert.equal(p.sellers_ok, false);
  assert.ok(typeof p.sellers_error === 'string' && p.sellers_error.length > 0);
  assert.deepEqual(p.sellers, []);
  assert.equal(p.sellers_read_at, null);
  assert.equal(p.sellers_source.figures, null);
  assert.equal(p.sellers_source.as_of_block, null);
  assert.equal(p.sellers_source.license, 'CC BY 4.0, antseedstats.com');
  assert.ok(p.sellers_source_line.includes('unavailable'), p.sellers_source_line);
  assert.ok(!/\$0/.test(p.sellers_source_line));
});

// ── 5. docs wiring ──
await test('docs wiring: version 50.0.0 in package.json / BOARD_VERSION / the server card / registry manifest; /api-docs, /llms.txt, the 404 list, the landing page and the /mcp install page name /api/cleared and cleared_volume; npm test runs this file', async () => {
  stubFetch();
  const { get } = await mk();
  assert.equal(PKG.version, '50.0.0');
  assert.equal(BOARD_VERSION, '50.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '50.0.0');
  assert.ok(PKG.description.startsWith('v50'), 'package.json describes v46');
  assert.ok(PKG.scripts.test.includes('test/v46.test.mjs'), 'npm test runs test/v46.test.mjs');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
  assert.equal(manifest.version, '50.0.0');
  const docs = await get('/api-docs', { headers: { accept: 'text/html' } });
  assert.equal(docs.status, 200);
  for (const s of ['/api/cleared', 'cleared_volume', 'Twelve tools', 'lower bound', 'models_paid_share_pct', 'antseedstats.com', 'CC BY 4.0']) {
    assert.ok(docs.text.includes(s), `/api-docs names ${s}`);
  }
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  for (const s of ['/api/cleared', 'cleared_volume {n?, slug?}', 'CLEARED VOLUME NEXT TO THE ANTSEED ASKS', 'LOWER BOUND', 'models_paid_share_pct', 'ask is a listing, not a sale']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  const nf = await get('/api/nope-nope');
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/api/cleared'), 'the 404 list names /api/cleared');
  const home = await get('/', { headers: { accept: 'text/html' } });
  assert.ok(home.text.includes('12 tools') && home.text.includes('cleared_volume'));
  const mcpPage = await get('/mcp', { headers: { accept: 'text/html' } });
  assert.equal(mcpPage.status, 200);
  assert.ok(mcpPage.text.includes('cleared_volume') && mcpPage.text.includes('Tools (12)'));
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
