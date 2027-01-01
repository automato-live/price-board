// v46.4 pre-deploy check for t205 — the LIVE board returned HTTP 500 JSON ("board failed") on
// GET /venues and GET /api/antseed-cleared while /, /prices, /finding and /api/cleared were 200:
// the deployed /venues handler still hit the failing on-chain antseed-cleared read.
//
// These tests prove, against the worker's real routes:
//   1. with an EMPTY D1 cache and the antseedstats sellers fetch REJECTING (a network error),
//      GET /venues is 200 HTML (the cleared section says unavailable, never $0) and
//      GET /api/antseed-cleared is 200 JSON ok:false carrying read_at and source — never a 500;
//   2. with an EMPTY D1 cache and a GOOD sellers read, GET /venues is 200 HTML with the cleared
//      per-seller table beside the cheapest ask, and GET /api/antseed-cleared is 200 JSON ok:true
//      with sellers, read_at and source;
//   3. a broken D1 (every prepare throws) with the sellers fetch rejecting still gives 200s;
//   4. every board upstream failing still renders /venues 200 HTML with the cleared table from
//      the antseedstats read and unavailable venue lines;
//   5. an unexpected throw inside a route never answers a 500 JSON: HTML routes render a 200 HTML
//      unavailable page, JSON routes answer 200 JSON ok:false, /mcp a JSON-RPC internal error.

import assert from 'node:assert/strict';
import {
  fakeD1, stubFetch, ANTSEED_SELLERS, ANTSEED_PRICES,
  VENICE, OPENROUTER, SURPLUS_PRICES, SURPLUS_MARKETS, DEEPINFRA, ANTSEED_SUMMARY, ANTSEED_MODELS,
} from './verify-fixtures.mjs';
import {
  parseSellersCleared, sellersClearedPayload, sellerAsksFromListings, CLEARED_MAX_SELLERS,
  ANTSEED_SELLERS_URL, SELLERS_LICENSE,
} from '../worker/antseed-cleared.js';
import { venuesPageHtml } from '../worker/pages.js';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

const ORIGIN = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v46routes=${++seq}`)).default;

const GES = '0x983e9de990b9ac8d36d373db5d0b49a4d7f7d826'; // GesundAI in the sellers fixture
const INS = '0xfc36cdd13d21335bc8e10eed79583754d2e48842'; // Inspectant
const SELLERS_HOST_RE = /antseedstats\.com\/api\/v1\/sellers/;

// The board's AntSeed listings fixture plus the two sellers fixture addresses, so the cleared
// table's cheapest-ask column has a real ask to sit beside (GesundAI $0.01 / $0.04).
const LISTINGS = {
  ...ANTSEED_PRICES,
  data: {
    ...ANTSEED_PRICES.data,
    listings: [
      ...ANTSEED_PRICES.data.listings,
      { seller: GES, seller_name: 'GesundAI', model: 'z-ai-glm-5-3', input_usd_per_m: 0.01, output_usd_per_m: 0.04, trusted: true, live: true, health: 'healthy' },
      { seller: INS, seller_name: 'Inspectant', model: 'z-ai-glm-5-3', input_usd_per_m: 0.2, output_usd_per_m: 0.6, trusted: true, live: true, health: 'healthy' },
    ],
  },
};

/** stubFetch for the board sources, with the antseedstats sellers URL overridable:
 *  - sellersThrow: the sellers fetch rejects (TypeError: network down)
 *  - sellersOk:   the sellers URL answers the good sellers fixture (even when antseedFail is on) */
function stubBoard(opts = {}, { sellersThrow = false, sellersOk = false } = {}) {
  stubFetch(opts);
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (SELLERS_HOST_RE.test(u)) {
      if (sellersThrow) throw new TypeError('fetch failed: network down');
      if (sellersOk) return new Response(JSON.stringify(ANTSEED_SELLERS), { status: 200 });
    }
    return inner(url, init);
  };
}

const mk = async (stubOpts = {}, wrapOpts = {}, db = null) => {
  stubBoard(stubOpts, wrapOpts);
  const worker = await freshWorker();
  const env = { DB: db ?? fakeD1() };
  const get = async (p, init = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + p, init), env, ctx);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* html / text */ }
    return { status: res.status, text, body, res, ct: (res.headers.get('content-type') ?? '').split(';')[0] };
  };
  return { worker, env, db: env.DB, get };
};

// ── 1. empty D1 cache + rejecting sellers fetch ──
await test('v46.4: empty D1 cache + a REJECTING antseedstats sellers fetch — GET /venues is 200 HTML with the cleared section saying unavailable (never $0) and GET /api/antseed-cleared is 200 JSON ok:false with read_at and source (never a 500 JSON)', async () => {
  const db = fakeD1();
  assert.equal(db.clearedCache.size, 0, 'the antseed_cleared_cache is empty before any read');
  const { get } = await mk({ antseed: LISTINGS }, { sellersThrow: true }, db);
  // /venues FIRST: an empty cache and a rejecting fetch must still render the page
  const venues = await get('/venues');
  assert.equal(venues.status, 200, 'GET /venues is HTTP 200');
  assert.equal(venues.ct, 'text/html', 'GET /venues is HTML');
  assert.ok(!/board failed/.test(venues.text), 'never the generic board failed body');
  assert.ok(venues.text.includes('The five <em>venues.</em>'), 'the venues page itself rendered');
  const li = venues.text.indexOf('id="cleared-onchain"');
  assert.ok(li > 0, 'the cleared per-seller section is on the page');
  const seg = venues.text.slice(Math.max(0, li - 1200), li + 600);
  assert.ok(/unavailable/.test(seg), 'the cleared section says unavailable');
  assert.ok(/no seller figure is shown, never zero/.test(venues.text), 'the unavailable line is explicit');
  assert.ok(!/\$0\.00/.test(venues.text), 'an unavailable read never shows $0');
  assert.ok(venues.text.includes('id="venice"') && venues.text.includes('id="antseed"'), 'the rest of the venues page is there');
  assert.equal(db.clearedCache.size, 0, 'a failed read stores nothing in D1');
  // /api/antseed-cleared: 200 JSON ok:false with read_at and source
  const api = await get('/api/antseed-cleared');
  assert.equal(api.status, 200, 'GET /api/antseed-cleared is HTTP 200');
  assert.equal(api.ct, 'application/json', 'GET /api/antseed-cleared is JSON');
  assert.equal(api.body.ok, false);
  assert.equal(api.body.unavailable, true);
  assert.equal(api.body.stale, false);
  assert.ok(/network down/.test(String(api.body.error)), api.body.error);
  assert.ok(!/board failed/.test(api.text), 'never the generic board failed body');
  assert.ok(typeof api.body.read_at === 'string' && api.body.read_at.length > 10, 'read_at is present');
  assert.equal(api.body.source.url, ANTSEED_SELLERS_URL);
  assert.equal(api.body.source.license, SELLERS_LICENSE);
  assert.deepEqual(api.body.sellers, []);
  // the same pair with ?fresh=1 does not change the answer
  const freshApi = await get('/api/antseed-cleared?fresh=1');
  assert.equal(freshApi.status, 200);
  assert.equal(freshApi.body.ok, false);
  assert.ok(typeof freshApi.body.read_at === 'string' && freshApi.body.source.url === ANTSEED_SELLERS_URL);
  const freshVenues = await get('/venues?fresh=1');
  assert.equal(freshVenues.status, 200);
  assert.equal(freshVenues.ct, 'text/html');
});

// ── 2. empty D1 cache + good sellers read ──
await test('v46.4: empty D1 cache + a good antseedstats sellers read — GET /venues is 200 HTML with the cleared per-seller table beside the cheapest ask and GET /api/antseed-cleared is 200 JSON ok:true with sellers, read_at and source', async () => {
  const db = fakeD1();
  assert.equal(db.clearedCache.size, 0, 'the antseed_cleared_cache is empty before the read');
  const { get } = await mk({ antseed: LISTINGS }, {}, db);
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.equal(venues.ct, 'text/html');
  assert.ok(!venues.text.includes('id="board-unavailable"'), 'the board read itself was fine');
  assert.ok(venues.text.includes('Top AntSeed sellers · cheapest ask beside cleared 24h USDC'), 'the cleared seller table is rendered');
  const gi = venues.text.indexOf('GesundAI');
  assert.ok(gi > 0, 'GesundAI is a row');
  const seg = venues.text.slice(gi, gi + 500);
  assert.ok(seg.includes('$0.01 / $0.04'), `cheapest ask beside the cleared figure: ${seg.slice(0, 200)}`);
  assert.ok(seg.includes('$6,703.33') && seg.includes('$87,972.57') && seg.includes('$227,781.38'), 'cleared 24h / 7d / all-time figures');
  const li = venues.text.indexOf('id="cleared-onchain"');
  const lseg = venues.text.slice(li, li + 900);
  assert.ok(/on-chain settled USDC indexed by antseedstats\.com/.test(lseg), lseg);
  assert.ok(/read at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(lseg), 'read_at is printed');
  assert.ok(lseg.includes('antseedstats.com/api/v1/sellers') && lseg.includes('CC BY 4.0, antseedstats.com'), 'source is printed');
  // the good read was stored in D1 (and the API answers the same figures from it)
  assert.equal(db.clearedCache.size, 1, 'the good read is cached in antseed_cleared_cache');
  const api = await get('/api/antseed-cleared?fresh=1');
  assert.equal(api.status, 200);
  assert.equal(api.ct, 'application/json');
  assert.equal(api.body.ok, true);
  assert.equal(api.body.unavailable, false);
  assert.ok(typeof api.body.read_at === 'string' && api.body.read_at.length > 10);
  assert.equal(api.body.source.url, ANTSEED_SELLERS_URL);
  assert.equal(api.body.source.license, SELLERS_LICENSE);
  assert.equal(api.body.source.figures, 'chain');
  assert.equal(api.body.sellers.length, 2);
  assert.equal(api.body.sellers[0].name, 'GesundAI');
  assert.equal(api.body.sellers[0].cleared_usdc_24h, 6703.33);
  assert.equal(api.body.sellers[0].ask.input_usd_per_m, 0.01);
  assert.equal(api.body.sellers[0].ask.output_usd_per_m, 0.04);
});

// ── 3. /venues first on a fresh isolate + empty cache ──
await test('v46.4: a fresh isolate with an EMPTY D1 cache answers GET /venues first with 200 HTML holding the cleared per-seller table (cached from its own read) and then GET /api/antseed-cleared 200 JSON ok:true', async () => {
  const db = fakeD1();
  assert.equal(db.clearedCache.size, 0);
  const { get } = await mk({ antseed: LISTINGS }, {}, db);
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.equal(venues.ct, 'text/html');
  assert.ok(venues.text.includes('$6,703.33') && venues.text.includes('$0.01 / $0.04'), 'the cleared table came from the sellers read on a cold cache');
  const api = await get('/api/antseed-cleared');
  assert.equal(api.status, 200);
  assert.equal(api.ct, 'application/json');
  assert.equal(api.body.ok, true);
  assert.equal(api.body.sellers.length, 2);
  assert.ok(typeof api.body.read_at === 'string');
  assert.equal(api.body.source.url, ANTSEED_SELLERS_URL);
});

// ── 4. broken D1 + rejecting sellers fetch ──
await test('v46.4: a broken D1 (every prepare throws) with the antseedstats sellers fetch REJECTING — GET /venues is 200 HTML with the unavailable line and GET /api/antseed-cleared is 200 JSON ok:false with read_at and source', async () => {
  const brokenDb = { prepare() { throw new Error('D1 down'); } };
  const { get } = await mk({ antseed: LISTINGS }, { sellersThrow: true }, brokenDb);
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.equal(venues.ct, 'text/html');
  assert.ok(!/board failed/.test(venues.text));
  assert.ok(venues.text.includes('id="cleared-onchain"') && /unavailable/.test(venues.text.slice(venues.text.indexOf('id="cleared-onchain"') - 1200, venues.text.indexOf('id="cleared-onchain"') + 600)));
  assert.ok(!/\$0\.00/.test(venues.text));
  const api = await get('/api/antseed-cleared');
  assert.equal(api.status, 200);
  assert.equal(api.ct, 'application/json');
  assert.equal(api.body.ok, false);
  assert.equal(api.body.unavailable, true);
  assert.ok(/network down/.test(String(api.body.error)), api.body.error);
  assert.ok(typeof api.body.read_at === 'string' && api.body.read_at.length > 10);
  assert.equal(api.body.source.url, ANTSEED_SELLERS_URL);
  assert.ok(!/board failed/.test(api.text));
});

// ── 5. every board upstream fails, sellers read OK ──
await test('v46.4: every board upstream fails (Venice, OpenRouter, AntSeed listings/summary/models, DeepInfra, Surplus, DIEM) while the antseedstats sellers read answers — /venues still renders 200 HTML with the cleared table and unavailable venue lines, never $0', async () => {
  const { get } = await mk({
    antseed: LISTINGS,
    veniceFail: true, openrouterFail: true, antseedFail: true, deepinfraFail: true,
    surplusPricesFail: true, surplusMarketsFail: true, diemFail: true,
  }, { sellersOk: true });
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.equal(venues.ct, 'text/html');
  assert.ok(!/board failed/.test(venues.text));
  assert.ok(venues.text.includes('Top AntSeed sellers · cheapest ask beside cleared 24h USDC'), 'the cleared table is rendered from the sellers read');
  assert.ok(venues.text.includes('GesundAI') && venues.text.includes('$6,703.33'), 'with the sellers figure');
  assert.ok(venues.text.includes('id="cleared-onchain"'));
  assert.ok(/unavailable/.test(venues.text), 'the venue sections say unavailable');
  assert.ok(!/\$0\.00/.test(venues.text), 'no $0 anywhere on the page');
  const api = await get('/api/antseed-cleared');
  assert.equal(api.status, 200);
  assert.equal(api.ct, 'application/json');
  assert.equal(api.body.ok, true);
  assert.equal(api.body.sellers.length, 2);
  assert.ok(typeof api.body.read_at === 'string');
  assert.equal(api.body.source.url, ANTSEED_SELLERS_URL);
  // the rest of the board still serves
  for (const p of ['/', '/prices', '/api/prices', '/api/health']) {
    const r = await get(p);
    assert.equal(r.status, 200, `${p} is 200 even with every board upstream down`);
  }
});

// ── 6. route guard: never a 500 JSON ──
await test('v46.4: an unexpected throw inside a route never answers a 500 JSON — /m/%E0%A4%A and /badge/%E0%A4%A.svg render a 200 HTML unavailable page, and routeUnavailableResponse answers a JSON route 200 ok:false (and /mcp a JSON-RPC internal error)', async () => {
  const worker = (await import('../worker/index.js?v46routes=guard')).default;
  const { routeUnavailableResponse } = await import('../worker/index.js?v46routes=guard');
  stubFetch();
  const env = { DB: fakeD1() };
  // decodeURIComponent throws on these paths inside the route -> the guard answers
  for (const p of ['/m/%E0%A4%A', '/badge/%E0%A4%A.svg']) {
    const res = await worker.fetch(new Request(ORIGIN + p), env, ctx);
    const text = await res.text();
    assert.equal(res.status, 200, `${p} status`);
    assert.ok((res.headers.get('content-type') ?? '').includes('text/html'), `${p} is HTML`);
    assert.ok(/The board is <em>unavailable<\/em> right now/.test(text), `${p} renders the unavailable page`);
    assert.ok(/unavailable/.test(text) && !/board failed/.test(text), `${p} body`);
  }
  // the JSON branch answers the board's unavailable convention, never a 500
  const rApi = routeUnavailableResponse(new Request(ORIGIN + '/api/prices'), new URL(ORIGIN + '/api/prices'), new Error('boom'));
  assert.equal(rApi.status, 200);
  assert.ok((rApi.headers.get('content-type') ?? '').includes('application/json'));
  const jApi = await rApi.json();
  assert.equal(jApi.ok, false);
  assert.equal(jApi.unavailable, true);
  assert.equal(jApi.error, 'board unavailable');
  assert.ok(typeof jApi.fetched_at === 'string' && jApi.fetched_at.length > 10);
  assert.ok(!/board failed/.test(JSON.stringify(jApi)));
  // /mcp gets a JSON-RPC internal error with 200
  const rMcp = routeUnavailableResponse(new Request(ORIGIN + '/mcp'), new URL(ORIGIN + '/mcp'), new Error('boom'));
  assert.equal(rMcp.status, 200);
  const jMcp = await rMcp.json();
  assert.equal(jMcp.jsonrpc, '2.0');
  assert.equal(jMcp.error.code, -32603);
  assert.ok(/board unavailable/.test(jMcp.error.message));
  // an HTML route through the helper is the 200 HTML unavailable page
  const rHtml = routeUnavailableResponse(new Request(ORIGIN + '/venues'), new URL(ORIGIN + '/venues'), new Error('boom'));
  assert.equal(rHtml.status, 200);
  assert.ok((rHtml.headers.get('content-type') ?? '').includes('text/html'));
  assert.ok(/The board is <em>unavailable<\/em> right now/.test(await rHtml.text()));
  // a text feed answers plain text, not a JSON 500
  const rTxt = routeUnavailableResponse(new Request(ORIGIN + '/llms.txt'), new URL(ORIGIN + '/llms.txt'), new Error('boom'));
  assert.equal(rTxt.status, 200);
  assert.ok((rTxt.headers.get('content-type') ?? '').includes('text/plain'));
});

// ── 7. the board-unavailable line on the venues page ──
await test('v46.4: venuesPageHtml with boardError prints the board-unavailable line and still shows the cleared seller table from the antseedstats read (never $0)', () => {
  const asks = sellerAsksFromListings([
    { seller: GES, seller_name: 'GesundAI', model: 'z-ai-glm-5-3', input_usd_per_m: 0.01, output_usd_per_m: 0.04, trusted: true, live: true, health: 'healthy' },
  ]);
  const parsed = parseSellersCleared(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  const cleared = sellersClearedPayload({ parsed, readAt: '2027-01-01T20:00:00.000Z', asks });
  const pageBoard = {
    fetched_at: '2027-01-01T20:00:00.000Z', rows: [], free_rows: [], counts: {},
    errors: { venice: 'board unavailable', openrouter: 'board unavailable', antseed: 'board unavailable', deepinfra: 'board unavailable', surplus: 'board unavailable', diem: 'board unavailable' },
    read_at_by_source: {}, stale_by_source: {}, diem: {}, antseed: {}, deepinfra: {}, surplus: {},
  };
  const htmlOut = venuesPageHtml({ board: pageBoard, stats: null, fetchedAt: pageBoard.fetched_at, origin: ORIGIN, clearedOnchain: cleared, boardError: 'board read failed' });
  assert.ok(htmlOut.includes('id="board-unavailable"'), 'the board-unavailable line is printed');
  assert.ok(/board read failed/.test(htmlOut), 'the reason is named');
  assert.ok(htmlOut.includes('GesundAI') && htmlOut.includes('$6,703.33'), 'the cleared table from the antseedstats read is still there');
  assert.ok(htmlOut.includes('$0.01 / $0.04'), 'with the cheapest ask beside it');
  assert.ok(!/\$0\.00/.test(htmlOut), 'no $0');
  // without boardError the line is absent (unchanged page)
  const normal = venuesPageHtml({ board: pageBoard, stats: null, fetchedAt: pageBoard.fetched_at, origin: ORIGIN, clearedOnchain: cleared });
  assert.ok(!normal.includes('id="board-unavailable"'));
});

// ── 8. broken D1 across every board route: no 500, no "board failed" ──
await test('v46.4: every board route with a broken D1 answers without a 500 or a "board failed" body (HTML pages are text/html, JSON routes are JSON)', async () => {
  const { get } = await mk({ antseed: LISTINGS }, {}, { prepare() { throw new Error('D1 down'); } });
  const htmlRoutes = ['/', '/venues', '/prices', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes', '/calculator', '/cards', '/finding', '/history', '/cost', '/spread', '/leaderboard', '/index'];
  const jsonRoutes = ['/api/prices', '/api/stats', '/api/health', '/api/cleared', '/api/antseed-cleared', '/api/finding', '/api/spread', '/api/leaderboard', '/api/index', '/api/changes', '/api/diem', '/api/antseed', '/api/sellers', '/api/deepinfra', '/api/surplus', '/api/gaps', '/api/movers', '/api/alerts', '/api/board', '/api/usage'];
  for (const p of htmlRoutes) {
    const r = await get(p);
    assert.notEqual(r.status, 500, `${p} is not a 500`);
    assert.equal(r.ct, 'text/html', `${p} is HTML`);
    assert.ok(!/board failed/.test(r.text), `${p} never says board failed`);
  }
  for (const p of jsonRoutes) {
    const r = await get(p);
    assert.notEqual(r.status, 500, `${p} is not a 500`);
    assert.equal(r.ct, 'application/json', `${p} is JSON`);
    assert.ok(!/board failed/.test(r.text), `${p} never says board failed`);
    if (r.body && typeof r.body === 'object') {
      assert.notEqual(r.body.error, 'board failed', `${p} body is not the generic board failed error`);
    }
  }
});

console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
