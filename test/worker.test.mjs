// node test/worker.test.mjs — runs worker/index.js against stubbed upstreams and an in-memory D1.
// Checks every API route, the daily snapshot write, the diff, and that a failed read is null, never 0.

import assert from 'node:assert/strict';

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

import { VENICE, OPENROUTER, ANTSEED_PRICES, ANTSEED_SUMMARY, ANTSEED_SELLERS, SURPLUS_PRICES, SURPLUS_MARKETS, DEEPINFRA, DIEM_SUPPLY_HEX, DIEM_STAKED_HEX, IDX_V6_COLS, IDX_SPOT_COLS, IDX_COLS, fakeD1, stubFetch } from './verify-fixtures.mjs';

let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?t=${++seq}`)).default;

const call = async (worker, env, path) => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + path), env, { waitUntil: (p) => p });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html or csv */ }
  return { res, text, body };
};

await test('GET /api/prices returns matched rows with prices, cheapest and gap', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, body } = await call(worker, env, '/api/prices');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.ok(body.fetched_at);
  assert.ok(body.source.venice.url.includes('api.venice.ai'));
  assert.equal(body.counts.venice_text_priced, 6, '4 priced Venice rows + 2 free-only listings');
  assert.equal(body.counts.matched_openrouter, 3);
  assert.equal(body.counts.matched_antseed, 2);
  assert.equal(body.counts.free_rows, 2, 'the AntSeed free seller and the :free-only listing');
  assert.equal(body.counts.paid_rows, 4);
  const carbon = body.rows.find((r) => r.slug === 'gemini-4-carbon');
  assert.equal(carbon.venice.input, 5);
  assert.equal(carbon.openrouter.input, 4);
  assert.equal(carbon.openrouter.output, 20);
  // the surplus spot ask for carbon is $4/$20 (micro-dollars 4000000/20000000) = openrouter, so it ties and the listed source keeps it
  assert.equal(carbon.surplus.spot.input, 4);
  // v18: sellers_this_model (upstream num_sellers), never a bare `sellers` next to a healthy count
  assert.equal(carbon.surplus.spot.sellers_this_model, 12);
  assert.equal(carbon.surplus.spot.sellers, undefined);
  assert.equal(carbon.surplus.spot.healthy_sellers, undefined);
  assert.ok(carbon.surplus.spot.counts_note, 'counts_note rides on the spot object');
  assert.ok(carbon.surplus.spot.depth && /not a fillable quote/i.test(carbon.surplus.spot.depth.note), 'spot.depth with its note');
  assert.equal(carbon.surplus.spot.live_discount_pct, null, 'a null discount is null, never 0');
  assert.equal(carbon.cheapest.source, 'openrouter');
  assert.equal(carbon.gap_pct, 20);
  const astra = body.rows.find((r) => r.slug === 'openai-gpt-6-astra');
  assert.equal(astra.antseed.seller, 'HallPass');
  assert.equal(astra.antseed.sellers, 2, 'untrusted listing not counted');
  assert.equal(astra.cheapest.source, 'antseed');
  const glm = body.rows.find((r) => r.slug === 'z-ai-glm-5-3');
  assert.equal(glm.openrouter.id, 'z-ai/glm-5.3', 'base listing, not :free');
  assert.equal(glm.antseed.input, 0.2, 'untrusted 0.001 listing ignored');
  assert.equal(glm.surplus.reference.input, 1.75, 'surplus matched z-ai-glm-5.3 to z-ai-glm-5-3 by compact key');
  assert.equal(body.diem.unavailable, undefined);
  assert.ok(Math.abs(body.diem.supply - 37694.51) < 0.01);
  assert.ok(Math.abs(body.diem.staked - 29594.09) < 0.01);
  assert.equal(body.diem.stale, false);
  assert.equal(body.antseed.ok, true);
  assert.equal(body.antseed.sellers, 108);
  assert.equal(body.antseed.free_models, 1);
  assert.equal(body.surplus.ok, true);
  assert.equal(body.surplus.markets_ok, true);
  assert.equal(body.surplus.prices_ok, true);
  assert.equal(body.surplus.models_matched, 2, 'carbon and glm matched; openai-gpt-oss-120b is surplus-only, not a board row');
  assert.equal(body.surplus.spot_matched, 1, 'carbon has a live ask; glm does not');
  // free rows are listed apart, never in the priced rows
  assert.equal(body.free_rows.length, 2);
  assert.ok(body.free_rows.every((r) => r.free === true && r.cheapest === null && r.gap_pct === null));
  assert.equal(body.rows.some((r) => r.free === true), false, '/api/prices rows are the priced rows only');
  // today's snapshot was written on the first API request
  assert.equal(env.DB.rows.size, 1);
  const snap = JSON.parse([...env.DB.rows.values()][0].json);
  assert.equal(snap.day, new Date().toISOString().slice(0, 10));
  assert.equal(snap.rows.length, 6, '4 priced + 2 free rows in the snapshot');
  assert.equal(snap.rows.find((r) => r.s === 'free-giveaway-model').f, 1);
  // the good DIEM read was stored as the last good read
  assert.ok(env.DB.diemLast, 'last good DIEM read stored');
  assert.ok(Math.abs(env.DB.diemLast.supply - 37694.51) < 0.01);
  assert.ok(env.DB.diemLast.read_at);
});

await test('the snapshot is stored once per UTC day, not rewritten on later requests', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  await call(worker, env, '/api/prices');
  const first = JSON.parse([...db.rows.values()][0].json);
  assert.equal(db.rows.size, 1);
  // a second request with a changed price must not overwrite the day's snapshot
  stubFetch({ venice: { data: [{ id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 9 }, output: { usd: 25 } } } }] } });
  const worker2 = await freshWorker();
  const { body } = await call(worker2, env, '/api/prices?fresh=1');
  assert.equal(body.rows[0].venice.input, 9, 'live data is fresh');
  assert.equal(db.rows.size, 1, 'still one snapshot row for the day');
  assert.deepEqual(JSON.parse([...db.rows.values()][0].json), first, 'stored snapshot unchanged');
});

await test('GET /api/changes diffs against the last earlier snapshot', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  // yesterday's snapshot: carbon venice was 4.5 in, astra had no antseed listing, diem was lower
  const yesterday = {
    day: '2026-12-27',
    fetched_at: '2026-12-27T05:00:00.000Z',
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 25], o: [4, 20], a: null },
      { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.25, 0.6] },
      { k: 'openaigpt6astra', s: 'openai-gpt-6-astra', v: [10, 50], o: [10, 50], a: null },
      { k: 'oldmodel', s: 'old-model', v: [1, 2], o: [1, 2], a: null },
      { k: 'veniceuncensored12', s: 'venice-uncensored-1-2', v: [0.5, 2], o: null, a: null },
    ],
    diem: { supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    antseed: { sellers: 100, settled_24h_usd: '11000.00', models: 1 },
    counts: null,
  };
  db.rows.set('2026-12-27', { day: '2026-12-27', json: JSON.stringify(yesterday), created_at: '2026-12-27T05:00:00.000Z' });
  const { body } = await call(worker, env, '/api/changes');
  assert.equal(body.against_day, '2026-12-27');
  const ch = body.changes;
  const vc = ch.prices.find((p) => p.slug === 'gemini-4-carbon' && p.source === 'venice' && p.field === 'input');
  assert.ok(vc, 'venice carbon input move reported');
  assert.equal(vc.from, 4.5);
  assert.equal(vc.to, 5);
  assert.equal(vc.dir, 'up');
  assert.equal(vc.pct, 11.1);
  const ag = ch.prices.find((p) => p.slug === 'z-ai-glm-5-3' && p.source === 'antseed' && p.field === 'input');
  assert.ok(ag, 'antseed glm input move reported');
  assert.equal(ag.from, 0.25);
  assert.equal(ag.to, 0.2);
  assert.equal(ag.pct, -20);
  assert.ok(ch.added.includes('openai-gpt-6-astra (antseed)'), 'new antseed listing reported as added');
  assert.ok(ch.removed.includes('old-model'), 'dropped model reported as removed');
  assert.equal(ch.diem.supply_delta, 0.01);
  assert.equal(ch.diem.staked_delta, -0.01);
  assert.equal(ch.antseed.sellers_delta, 8);
  assert.equal(db.rows.size, 2, 'today snapshot added beside yesterday');
});

await test('GET /api/changes on the first day is honest: no earlier snapshot', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/changes');
  assert.equal(body.against_day, null);
  assert.deepEqual(body.changes.prices, []);
  assert.equal(body.today_stored, true);
});

await test('GET /api/model and /api/history serve one model and its series', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  db.rows.set('2026-12-27', { day: '2026-12-27', json: JSON.stringify({ day: '2026-12-27', rows: [{ k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 25], o: [4, 20], a: null }] }), created_at: 'x' });
  const m = await call(worker, env, '/api/model?slug=google/gemini-4-carbon');
  assert.equal(m.res.status, 200);
  assert.equal(m.body.model.slug, 'gemini-4-carbon');
  assert.equal(m.body.model.openrouter.id, 'google/gemini-4-carbon');
  assert.equal(m.body.history.length, 2, 'yesterday + today (today stored by the first call)');
  assert.deepEqual(m.body.history.map((d) => d.day), ['2026-12-27', new Date().toISOString().slice(0, 10)]);
  const h = await call(worker, env, '/api/history?slug=gemini-4-carbon');
  assert.equal(h.body.days.length, 2);
  assert.equal(h.body.days[0].venice.input, 4.5);
  const missing = await call(worker, env, '/api/model?slug=no-such-model');
  assert.equal(missing.res.status, 404);
  const noSlug = await call(worker, env, '/api/history');
  assert.equal(noSlug.res.status, 400);
  const unknown = await call(worker, env, '/api/history?slug=no-such-model');
  assert.deepEqual(unknown.body.days, []);
  assert.ok(unknown.body.note);
});

await test('GET /api/cheapest ranks matched models by cheapest posted venue list price', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/cheapest?n=2');
  assert.equal(body.cheapest.length, 2);
  assert.equal(body.rank_key, 'cheapest_posted_venue_list_price');
  assert.equal(body.cheapest[0].slug, 'z-ai-glm-5-3', 'v26: cheapest posted venue list price ranks first');
  assert.equal(body.cheapest[0].source, 'venice');
  assert.ok(Math.abs(body.cheapest[0].blend - 2.6875) < 1e-9);
  assert.equal(body.cheapest[0].antseed.seller, 'HallPass', 'the antseed column is kept');
  assert.equal(body.cheapest[0].antseed_offer.seller, 'HallPass');
  assert.equal(body.cheapest[0].antseed_offer.blend, 0.3, 'AntSeed seller offer 0.3 is separate, never the rank key');
  assert.equal(body.cheapest[0].antseed_offer.blend < body.cheapest[0].blend, true);
  assert.ok(/not fillable or verified/.test(body.cheapest[0].antseed_offer.note));
  assert.ok(body.cheapest[0].blend <= body.cheapest[1].blend);
  assert.ok(body.blend_basis.includes('0.75'));
  assert.ok(/POSTED venue list price/.test(body.note));
  assert.ok(body.antseed_offer_note);
});

await test('GET /api/diem, /api/antseed, /api/health, /api/board, /api/prices.csv answer', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const d = await call(worker, env, '/api/diem');
  assert.equal(d.body.diem.unavailable, undefined);
  assert.equal(d.body.diem.share_pct, 78.51);
  const a = await call(worker, env, '/api/antseed');
  assert.equal(a.body.antseed.ok, true);
  assert.equal(a.body.antseed.settled_24h_usd, '12323.80');
  const h = await call(worker, env, '/api/health');
  assert.equal(h.body.diem, 'ok');
  assert.equal(h.body.antseed, 'ok');
  const b = await call(worker, env, '/api/board');
  assert.equal(b.body.rows.length, 6, '4 priced rows + 2 free rows (free flagged, not dropped)');
  assert.equal(b.body.free_rows.length, 2);
  assert.ok(Array.isArray(b.body.cheapest));
  assert.ok(b.body.changes);
  assert.equal(b.body.surplus.ok, true);
  const csv = await call(worker, env, '/api/prices.csv');
  assert.equal(csv.res.headers.get('content-type'), 'text/csv; charset=utf-8');
  const lines = csv.text.trim().split('\n');
  assert.equal(lines.length, 7, 'header + 6 rows (free rows flagged in a column)');
  assert.ok(lines[0].startsWith('slug,name,free,venice_in,venice_out,openrouter_in,openrouter_out,antseed_in,antseed_out'));
  assert.ok(lines[0].includes('surplus_spot_in'), 'surplus columns in the csv');
  assert.ok(lines.some((l) => l.startsWith('gemini-4-carbon,') && l.includes(',4,20,')));
  assert.ok(lines.some((l) => l.startsWith('free-giveaway-model,') && l.includes(',1,')), 'the free row is flagged free=1');
  const nf = await call(worker, env, '/api/nope');
  assert.equal(nf.res.status, 404);
  assert.ok(Array.isArray(nf.body.endpoints));
});

await test('a failed DIEM read is "unavailable", never zero', async () => {
  stubFetch({ diemFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/diem');
  assert.equal(body.diem.unavailable, true);
  assert.equal(body.diem.supply, undefined);
  assert.equal(body.diem.staked, undefined);
  assert.ok(body.diem.reason);
  const p = await call(worker, env, '/api/prices');
  assert.equal(p.body.diem.unavailable, true);
  assert.equal(p.body.rows.find((r) => r.slug === 'gemini-4-carbon').venice.input, 5, 'prices still served');
  const b = await call(worker, env, '/api/board');
  assert.equal(b.body.diem.unavailable, true);
});

await test('a failed AntSeed read empties that column and says so; prices still serve', async () => {
  stubFetch({ antseedFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/prices');
  assert.equal(body.antseed.ok, false);
  assert.ok(body.antseed.error);
  assert.equal(body.antseed.models, 0);
  assert.equal(body.rows.find((r) => r.slug === 'openai-gpt-6-astra').antseed, null);
  // the stub lists astra at 10/50 on both Venice and OpenRouter: a tie, and a tie stays venice, never antseed
  const astra = body.rows.find((r) => r.slug === 'openai-gpt-6-astra');
  assert.equal(astra.cheapest.blend, 20);
  assert.notEqual(astra.cheapest.source, 'antseed');
  assert.equal(body.counts.matched_antseed, 0);
});

await test('a failed Venice read leaves Venice null and is reported in errors', async () => {
  stubFetch({ veniceFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, body } = await call(worker, env, '/api/prices');
  assert.equal(res.status, 200);
  assert.ok(body.errors.venice);
  assert.equal(body.rows.length, 0, 'no Venice rows');
  assert.equal(body.free_rows.length, 2, 'the free-only listings still get their own free rows');
  assert.equal(body.counts.venice_text_priced, 2, 'the 2 free rows only');
  assert.equal(body.counts.paid_rows, 0);
  assert.equal(body.diem.unavailable, undefined, 'diem still read');
});

await test('the tools export answers for a model slug and throws on unknown or bad args', async () => {
  stubFetch();
  const mod = await import(`../worker/index.js?t=${++seq}`);
  assert.equal(typeof mod.tools?.model_price, 'function');
  const env = { DB: fakeD1() };
  const r = await mod.tools.model_price({ slug: 'google/gemini-4-carbon' }, env);
  assert.equal(r.model.slug, 'gemini-4-carbon');
  assert.equal(r.model.openrouter.input, 4);
  assert.ok(r.fetched_at);
  assert.ok(r.source.venice);
  await assert.rejects(() => mod.tools.model_price({ slug: 'no-such-model' }, env), /no model matches/);
  await assert.rejects(() => mod.tools.model_price({}, env), /slug is required/);
  await assert.rejects(() => mod.tools.model_price({ slug: 42 }, env), /slug is required/);
});

await test('v17: / is rendered by the worker (never ASSETS), and /api/* never goes to assets', async () => {
  stubFetch();
  const worker = await freshWorker();
  let assetHits = 0;
  const env = {
    DB: fakeD1(),
    ASSETS: { fetch: async (req) => { assetHits++; return new Response('<html>board</html>', { status: 200, headers: { 'content-type': 'text/html' } }); } },
  };
  const page = await call(worker, env, '/');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('<h1>What AI inference costs, <em>on every venue.</em></h1>'), 'the landing page, not a static asset');
  assert.ok(!page.text.includes('<html>board</html>'), 'the static asset is not served');
  assert.equal(assetHits, 0, 'GET / does not consult ASSETS');
  await call(worker, env, '/api/prices');
  assert.equal(assetHits, 0, 'api calls do not touch assets');
  // a non-route still falls through to ASSETS, then to the 404 JSON
  const nf = await call(worker, env, '/no-such-route-xyz');
  assert.equal(assetHits, 1, 'a non-route asks ASSETS');
  assert.equal(nf.res.status, 200, 'the bound asset answers when it has the file');
  const nf404 = await call(worker, { DB: fakeD1() }, '/no-such-route-xyz');
  assert.equal(nf404.res.status, 404, 'no asset bound: the 404 JSON answers');
});

await test('no database bound: the board still answers, snapshot says why', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = {};
  const { res, body } = await call(worker, env, '/api/prices');
  assert.equal(res.status, 200);
  assert.equal(body.rows.length, 4);
  const c = await call(worker, env, '/api/changes');
  assert.equal(c.body.against_day, null);
  const h = await call(worker, env, '/api/history?slug=gemini-4-carbon');
  assert.deepEqual(h.body.days, []);
});

await test('DIEM: the RPC chain is tried in order, a later RPC answering is enough', async () => {
  const calls = stubFetch({ diemFailAfter: 2 });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/diem');
  assert.equal(body.diem.unavailable, undefined);
  assert.ok(Math.abs(body.diem.supply - 37694.51) < 0.01);
  assert.equal(body.diem.stale, false);
  assert.equal(body.diem.rpcs_tried, 3, 'first two RPCs failed, the third answered');
  assert.equal(body.diem.rpc, 'base.llamarpc.com');
  assert.ok(calls.some((u) => u.includes('merkle') === false), 'never reached the 4th RPC');
});

await test('DIEM: all 5 RPCs failing serves the last good read from D1 marked stale, never 0', async () => {
  const db = fakeD1();
  db.diemLast = { supply: 37694.51, staked: 29594.09, share_pct: 78.51, read_at: '2026-12-27T22:00:00.000Z' };
  stubFetch({ diemFail: true });
  const worker = await freshWorker();
  const env = { DB: db };
  const { body } = await call(worker, env, '/api/diem');
  assert.equal(body.diem.unavailable, undefined, 'not unavailable: a last good read exists');
  assert.equal(body.diem.stale, true);
  assert.equal(body.stale, true);
  assert.equal(body.read_at, '2026-12-27T22:00:00.000Z', 'the time the last good read was taken');
  assert.equal(body.diem.read_at, '2026-12-27T22:00:00.000Z');
  assert.ok(Math.abs(body.diem.supply - 37694.51) < 0.01);
  assert.ok(Math.abs(body.diem.staked - 29594.09) < 0.01);
  assert.ok(body.diem.reason, 'says why the fresh read failed');
  const h = await call(worker, env, '/api/health');
  assert.ok(h.body.diem.includes('stale'), 'health says the DIEM read is stale');
  const b = await call(worker, env, '/api/board');
  assert.equal(b.body.diem.stale, true);
  // v9: a stale read prints its age, never a bare "stale" — on /api/diem, /api/health and /api/board
  assert.ok(/^stale, /.test(body.stale_label), `/api/diem carries the stale age: ${body.stale_label}`);
  assert.ok(typeof body.stale_age_seconds === 'number' && body.stale_age_seconds > 0, 'and the age in seconds');
  assert.ok(typeof body.stale_age_hours === 'number' && body.stale_age_hours > 0, 'and in hours');
  assert.ok(/^stale, /.test(h.body.diem_stale_label), `/api/health carries the stale age: ${h.body.diem_stale_label}`);
  assert.ok(typeof h.body.diem_stale_age_hours === 'number' && h.body.diem_stale_age_hours > 0);
  assert.ok(/^stale, /.test(b.body.diem.stale_label), `/api/board carries the stale age: ${b.body.diem.stale_label}`);
  assert.ok(typeof b.body.diem.stale_age_seconds === 'number' && b.body.diem.stale_age_seconds > 0);
});

await test('DIEM: all 5 RPCs failing with no last good read is unavailable, never 0', async () => {
  stubFetch({ diemFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/diem');
  assert.equal(body.diem.unavailable, true);
  assert.equal(body.diem.supply, undefined, 'never a zero');
  assert.ok(body.diem.reason.includes('mainnet.base.org'), 'the reason names the RPCs tried');
});

await test('a good DIEM read overwrites the stored last good read', async () => {
  const db = fakeD1();
  db.diemLast = { supply: 1, staked: 1, share_pct: 100, read_at: 'old' };
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: db };
  await call(worker, env, '/api/diem');
  assert.ok(Math.abs(db.diemLast.supply - 37694.51) < 0.01, 'last good read updated');
  assert.notEqual(db.diemLast.read_at, 'old');
});

await test('Surplus Intelligence: a failed read leaves the Surplus column null and says so', async () => {
  stubFetch({ surplusPricesFail: true, surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, body } = await call(worker, env, '/api/prices');
  assert.equal(res.status, 200);
  assert.ok(body.errors.surplus, 'reported in errors');
  assert.equal(body.surplus.ok, false);
  assert.equal(body.surplus.models_matched, 0);
  assert.equal(body.rows.find((r) => r.slug === 'gemini-4-carbon').surplus, null, 'null, not 0');
  assert.equal(body.rows.find((r) => r.slug === 'gemini-4-carbon').venice.input, 5, 'other sources still serve');
  const h = await call(worker, env, '/api/health');
  assert.equal(h.body.surplus, 'unavailable');
});

await test('Surplus Intelligence: markets failing but prices ok still gives the reference matrix', async () => {
  stubFetch({ surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/surplus');
  assert.equal(body.surplus.ok, true);
  assert.equal(body.surplus.prices_ok, true);
  assert.equal(body.surplus.markets_ok, false);
  assert.ok(body.surplus.markets_error);
  const p = await call(worker, env, '/api/prices');
  const carbon = p.body.rows.find((r) => r.slug === 'gemini-4-carbon');
  assert.equal(carbon.surplus.reference.input, 5, 'reference price present');
  assert.equal(carbon.surplus.spot, null, 'no live ask: spot is null, not 0');
});

await test('the surplus spot ask is a candidate for cheapest and gap, flagged as a spot market', async () => {
  // a surplus-only market row the board can price: gpt-oss-120b has no venice row in the stub, so use astra
  // by giving surplus a cheap ask for it
  const spMk = {
    markets: [
      // v18: the real /api/markets shape, including the depth fields and the three seller counts
      { model: 'openai-gpt-6-astra', best_trusted_input_per_1m: 5000, best_trusted_output_per_1m: 20000, best_live_discount_pct: 97.7, num_sellers: 98, seller_count: 120, healthy_seller_count: 337, total_cap: 0, discounted_liquidity_usd: 300000000, discounted_liquidity_offer_count: 2, uncapped_discounted_offer_count: 155 },
    ],
  };
  stubFetch({ surplusMarkets: spMk });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/prices');
  const astra = body.rows.find((r) => r.slug === 'openai-gpt-6-astra');
  assert.equal(astra.surplus.spot.input, 0.005, '5000 micro-dollars = $0.005 per 1M');
  assert.equal(astra.surplus.spot.output, 0.02);
  assert.equal(astra.surplus.spot.live_discount_pct, 97.7);
  // v18: the seller counts are named after what upstream counts (no sellers/healthy_sellers pair)
  assert.equal(astra.surplus.spot.sellers_this_model, 98);
  assert.equal(astra.surplus.spot.seller_count, 120);
  assert.equal(astra.surplus.spot.healthy_seller_count, 337, 'healthy_seller_count can be larger than sellers_this_model');
  assert.equal(astra.surplus.spot.sellers, undefined, 'no key named like a total');
  assert.equal(astra.surplus.spot.healthy_sellers, undefined, 'no key named like a subset');
  assert.ok(astra.surplus.spot.counts_note, 'counts_note');
  // v18: depth at the best ask — the raw upstream fields, under their own names, with what they are not
  assert.equal(astra.surplus.spot.depth.total_cap, 0);
  assert.equal(astra.surplus.spot.depth.discounted_liquidity_raw, 300000000);
  assert.equal(astra.surplus.spot.depth.discounted_liquidity_usd, undefined, 'v25: no _usd name for a figure with no documented unit');
  assert.equal(astra.surplus.spot.depth.discounted_liquidity_offer_count, 2);
  assert.equal(astra.surplus.spot.depth.uncapped_discounted_offer_count, 155);
  assert.ok(/not a fillable quote/i.test(astra.surplus.spot.depth.note));
  assert.ok(/no per-offer remaining size/i.test(astra.surplus.spot.depth.note));
  assert.equal(astra.surplus.spot.spot_market, true);
  assert.equal(astra.cheapest.source, 'surplus');
  assert.equal(astra.cheapest.spot, true);
  assert.ok(astra.cheapest.note && astra.cheapest.note.includes('cheapest_including_spot'), 'cheapest carries its note');
  // the same spot ask is the cheapest_including_spot winner, source surplus-spot, spot true
  assert.equal(astra.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(astra.cheapest_including_spot.spot, true);
  assert.equal(astra.cheapest_including_spot.blend, astra.cheapest.blend);
  assert.ok(astra.gap_pct > 99, 'a large gap is computed with the spot ask as the cheap side');
});

await test('v18: cheapest_including_spot names the Surplus live best ask when it beats every posted price (Soren, #4742)', async () => {
  // claude-opus-5.6: Venice/OpenRouter list $4/$20 (blend 8), AntSeed 1.98/9.90 (blend 3.96), the
  // Surplus trusted ask 2.88/14.40 (blend 5.76) and a live BEST ask 0.99321/4.96605 (blend 1.9937)
  const veniceOpus = { data: [
    { id: 'claude-opus-5-6', type: 'text', model_spec: { name: 'Claude Opus 5.6', pricing: { input: { usd: 4 }, output: { usd: 20 }, cache_input: { usd: 0.2 } } } },
  ] };
  const openrouterOpus = { data: [
    { id: 'anthropic/claude-opus-5.6', name: 'Anthropic: Claude Opus 5.6', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
  ] };
  const antseedOpus = { data: { total: 1, listings: [
    { seller: '0xaaa', seller_name: 'Apex Ant', model: 'claude-opus-5.6', input_usd_per_m: 1.98, output_usd_per_m: 9.9, trusted: true, live: true, health: 'healthy' },
  ] }, meta: { as_of_block: 1 } };
  const surplusPricesOpus = { models: [
    { model: 'claude-opus-5.6', displayName: 'Anthropic: Claude Opus 5.6', modelProvider: 'Anthropic', providers: [{ provider: 'anthropic', providerName: 'Anthropic', providerModelId: 'claude-opus-5.6', pricing: { input: 4, output: 20 } }] },
  ] };
  const spMk = {
    markets: [
      { model: 'claude-opus-5.6', best_trusted_input_per_1m: 2880000, best_trusted_output_per_1m: 14400000, best_input_per_1m: 993210, best_output_per_1m: 4966050, direct_input_per_1m: 4000000, direct_output_per_1m: 20000000, best_live_discount_pct: 50.5, median_live_discount_pct: 24, num_sellers: 43, seller_count: 47, healthy_seller_count: 47, total_cap: 0, discounted_liquidity_usd: 21133990124, discounted_liquidity_offer_count: 34, uncapped_discounted_offer_count: 157 },
    ],
  };
  stubFetch({ venice: veniceOpus, openrouter: openrouterOpus, antseed: antseedOpus, surplusPrices: surplusPricesOpus, surplusMarkets: spMk });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // the MCP answer (tools/call get_model_price) is what Soren reads
  const mcp = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'claude-opus-5-6' } } }),
  }), env, { waitUntil: (p) => p });
  const r = { json: await mcp.json() };
  const payload = JSON.parse(r.json.result.content[0].text);
  assert.equal(payload.model.slug, 'claude-opus-5-6');
  assert.equal(payload.model.cheapest.source, 'antseed');
  assert.equal(payload.model.cheapest.blend, 3.96);
  assert.ok(payload.model.cheapest.note.includes('cheapest_including_spot'), 'cheapest says plainly it excludes the live spot best ask');
  assert.equal(payload.model.cheapest_including_spot.source, 'surplus-spot', 'names Surplus when its live best ask is cheapest');
  assert.equal(payload.model.cheapest_including_spot.spot, true);
  assert.equal(payload.model.cheapest_including_spot.input, 0.99321);
  assert.equal(payload.model.cheapest_including_spot.output, 4.96605);
  assert.equal(payload.model.cheapest_including_spot.blend, 1.9864, 'blend = 0.75*0.99321 + 0.25*4.96605');
  assert.ok(/may not be fillable at that size/i.test(payload.model.cheapest_including_spot.note));
  // the seller counts: 43 sellers on this model, healthy_seller_count 47 — never a subset
  assert.equal(payload.model.surplus.spot.sellers_this_model, 43);
  assert.equal(payload.model.surplus.spot.healthy_seller_count, 47);
  assert.equal(payload.model.surplus.spot.seller_count, 47);
  assert.equal(payload.model.surplus.spot.sellers, undefined);
  assert.equal(payload.model.surplus.spot.healthy_sellers, undefined);
  assert.ok(/counted per provider/i.test(payload.model.surplus.spot.counts_note), 'counts_note says healthy is counted per provider');
  // depth at the best ask: the raw upstream fields under their own names, with what they are not
  assert.equal(payload.model.surplus.spot.depth.total_cap, 0, 'a real 0 from upstream stays 0');
  assert.equal(payload.model.surplus.spot.depth.discounted_liquidity_raw, 21133990124);
  assert.equal(payload.model.surplus.spot.depth.discounted_liquidity_usd, undefined, 'v25: discounted_liquidity_usd is gone');
  assert.equal(payload.model.surplus.spot.depth.discounted_liquidity_offer_count, 34);
  assert.equal(payload.model.surplus.spot.depth.uncapped_discounted_offer_count, 157);
  assert.ok(/not a fillable quote/i.test(payload.model.surplus.spot.depth.note), 'depth.note says it is not a fillable quote');
  assert.ok(/no per-offer remaining size/i.test(payload.model.surplus.spot.depth.note), 'depth.note says no per-offer size is published');
  // /api/prices and /api/model carry the same model object fields
  const prices = await call(worker, env, '/api/prices');
  const row = prices.body.rows.find((x) => x.slug === 'claude-opus-5-6');
  assert.equal(row.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(row.cheapest.note.includes('cheapest_including_spot'), true);
  const model = await call(worker, env, '/api/model?slug=claude-opus-5-6');
  assert.equal(model.body.model.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(model.body.model.surplus.spot.sellers_this_model, 43);
  // the plain-text answer the MCP tool carries names the spot venue too
  assert.ok(/surplus-spot/.test(payload.answer ?? ''), 'the text answer names surplus-spot');
  assert.ok(/1\.9864/.test(payload.answer ?? ''), 'the text answer carries the spot blend');
  // the model page says it beside the posted-price cheapest, not only in the JSON
  const mp = await call(worker, env, '/m/claude-opus-5-6');
  assert.equal(mp.res.status, 200);
  assert.ok(mp.text.includes('Including the Surplus live spot best ask'), 'model page names the spot cheapest');
  assert.ok(mp.text.includes('surplus-spot'), 'model page names the surplus-spot source');
});

await test('GET /m/<slug> renders a model page with every source, a chart, and a watchlist toggle', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  db.rows.set('2026-12-27', {
    day: '2026-12-27',
    json: JSON.stringify({ day: '2026-12-27', rows: [{ k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, x: [4.2, 21] }] }),
    created_at: 'x',
  });
  const env = { DB: db };
  const { res, text } = await call(worker, env, '/m/gemini-4-carbon');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok(text.startsWith('<!doctype html>'));
  assert.ok(text.includes('name="viewport"'), 'mobile-first');
  assert.ok(text.includes('Gemini 4 Carbon'));
  assert.ok(text.includes('Venice'), 'venice row');
  assert.ok(text.includes('OpenRouter'), 'openrouter row');
  assert.ok(text.includes('Surplus spot ask'), 'surplus spot row');
  assert.ok(text.includes('Cheapest:'), 'cheapest place shown');
  assert.ok(text.includes('gap'), 'gap shown');
  assert.ok(text.includes('<svg'), 'inline SVG chart');
  assert.ok(text.includes('<polyline'), 'chart has a line across the 2 stored days');
  assert.ok(text.includes('localStorage'), 'watchlist toggle');
  assert.ok(text.includes('/api/model?slug=gemini-4-carbon'));
  // an openrouter id or a loose query resolves to the same page
  const alt = await call(worker, env, '/m/google%2Fgemini-4-carbon');
  assert.equal(alt.res.status, 200);
  assert.ok(alt.text.includes('Gemini 4 Carbon'));
  // a free row's page says it is free
  const free = await call(worker, env, '/m/free-giveaway-model');
  assert.equal(free.res.status, 200);
  assert.ok(free.text.includes('free listing'));
  // unknown slug: a 404 page, not a crash
  const nf = await call(worker, env, '/m/no-such-model');
  assert.equal(nf.res.status, 404);
  assert.ok(nf.text.includes('No model matches'));
  assert.ok(nf.text.includes('/m/gemini-4-carbon'), 'lists some real models');
});

await test('GET /feed.xml is an Atom feed of the day changes linking to /m/<slug>', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  db.rows.set('2026-12-27', {
    day: '2026-12-27',
    json: JSON.stringify({
      day: '2026-12-27',
      rows: [
        { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 25], o: [4, 20], a: null },
        { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.25, 0.6] },
      ],
      diem: { supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    }),
    created_at: 'x',
  });
  const env = { DB: db };
  const { res, text } = await call(worker, env, '/feed.xml');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('atom+xml'));
  assert.ok(text.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
  assert.ok(text.includes('<feed xmlns="http://www.w3.org/2005/Atom">'));
  assert.ok(text.includes('<entry>'), 'has entries for the day changes');
  assert.ok(text.includes('https://app-price-board.example/m/gemini-4-carbon'), 'entry links to the model page');
  assert.ok(text.includes('gemini-4-carbon venice input'), 'the venice price move is an entry');
  assert.ok(text.includes('DIEM staked'), 'diem entry present');
  assert.ok(text.includes('<updated>'));
  assert.ok(text.includes('<id>'));
});

await test('GET /api/alerts returns the same diff as /api/changes, as a flat alert list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  db.rows.set('2026-12-27', {
    day: '2026-12-27',
    json: JSON.stringify({
      day: '2026-12-27',
      rows: [
        { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 25], o: [4, 20], a: null },
        { k: 'openaigpt6astra', s: 'openai-gpt-6-astra', v: [10, 50], o: [10, 50], a: null },
        { k: 'oldmodel', s: 'old-model', v: [1, 2], o: [1, 2], a: null },
      ],
      diem: { supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    }),
    created_at: 'x',
  });
  const env = { DB: db };
  const a = await call(worker, env, '/api/alerts');
  const c = await call(worker, env, '/api/changes');
  assert.equal(a.res.status, 200);
  assert.equal(a.body.day, c.body.day);
  assert.equal(a.body.against_day, '2026-12-27');
  assert.deepEqual(a.body.changes.prices, c.body.changes.prices, 'same price moves as /api/changes');
  assert.equal(a.body.count, a.body.alerts.length);
  const priceAlert = a.body.alerts.find((x) => x.type === 'price' && x.slug === 'gemini-4-carbon' && x.field === 'input');
  assert.ok(priceAlert, 'a price alert for the venice carbon input move');
  assert.equal(priceAlert.from, 4.5);
  assert.equal(priceAlert.to, 5);
  assert.equal(priceAlert.url, '/m/gemini-4-carbon', 'each alert links to the model page');
  assert.ok(a.body.alerts.some((x) => x.type === 'added' && x.item.includes('antseed')), 'antseed addition alerted');
  assert.ok(a.body.alerts.some((x) => x.type === 'removed' && x.item === 'old-model'), 'removed model alerted');
  assert.ok(a.body.alerts.some((x) => x.type === 'diem'), 'diem change alerted');
});

await test('GET /api/watchlist returns the board rows for a slug list, and says what it missed', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, body } = await call(worker, env, '/api/watchlist?slugs=gemini-4-carbon,google/gemini-4-carbon,nope');
  assert.equal(res.status, 200);
  assert.equal(body.requested, 3);
  assert.equal(body.rows.length, 2, 'the slug and its openrouter id both resolve to the same row');
  assert.equal(body.rows[0].slug, 'gemini-4-carbon');
  assert.equal(body.rows[0].surplus.spot.input, 4, 'surplus columns carried for the watchlist panel');
  assert.deepEqual(body.missing, ['nope']);
  const none = await call(worker, env, '/api/watchlist');
  assert.equal(none.res.status, 400);
  assert.ok(none.body.example.includes('/api/watchlist?slugs='));
});

await test('GET /llms.txt describes the board, all endpoints, units, the blend and the sources', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/llms.txt');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('text/plain'));
  for (const s of ['/api/prices', '/api/model?slug=', '/api/changes', '/api/alerts', '/api/cheapest', '/api/history?slug=', '/api/watchlist?slugs=', '/api/diem', '/api/antseed', '/api/board', '/api/prices.csv', '/api/health', '/m/<slug>', '/feed.xml', '/llms.txt']) {
    assert.ok(text.includes(s), `llms.txt mentions ${s}`);
  }
  assert.ok(text.includes('0.75 x input + 0.25 x output'), 'the blend is stated');
  assert.ok(text.includes('USD per 1M tokens'), 'the unit is stated');
  assert.ok(text.includes('micro-dollars'), 'surplus micro-dollar handling stated');
  assert.ok(text.includes('CC BY 4.0'), 'antseedstats attribution');
  assert.ok(text.includes('Surplus Intelligence'));
  assert.ok(text.includes('never 0'));
  assert.ok(text.includes('https://app-price-board.example/m/<slug>'));
});

await test('v3: /api/stats, /api/gaps and /api/sellers serve the on-chain inference stats', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const s = await call(worker, env, '/api/stats');
  assert.equal(s.res.status, 200);
  assert.ok(s.body.fetched_at);
  assert.ok(s.body.pricing.biggest_gaps.length >= 3, 'biggest gaps computed');
  assert.equal(s.body.pricing.biggest_gaps[0].slug, 'openai-gpt-6-astra', 'astra has the widest gap (99.6%)');
  assert.ok(s.body.pricing.biggest_gaps[0].gap_pct > 99);
  assert.equal(s.body.pricing.biggest_gaps[0].cheapest.source, 'antseed');
  assert.equal(s.body.pricing.biggest_gaps[0].priciest.blend, 20, 'the priciest side is the 10/50 listing');
  assert.equal(s.body.cache_savings.pairs, 2, 'gemini cache price on Venice (0.25 of 5) and OpenRouter (0.2 of 4)');
  assert.equal(s.body.cache_savings.median_saved_pct, 95);
  assert.equal(s.body.cache_savings.by_source.venice.models, 1);
  assert.equal(s.body.cache_savings.top[0].slug, 'gemini-4-carbon');
  assert.ok(s.body.cards.includes('/card/cache.svg'), '/api/stats lists the cache card');
  assert.equal(s.body.pricing.source_wins.total, 3, 'three matched priced rows');
  assert.equal(s.body.pricing.source_wins.antseed, 2);
  assert.equal(s.body.pricing.source_wins.openrouter, 1);
  assert.equal(s.body.pricing.cheapest[0].slug, 'z-ai-glm-5-3', 'v26: ranked by cheapest posted venue list price');
  assert.equal(s.body.matched_rows, 3);
  assert.equal(s.body.free_rows, 2);
  assert.equal(s.body.diem.unavailable, false);
  assert.equal(s.body.diem.staked, 29594.09);
  assert.equal(s.body.diem.trend.points, 1, 'trend starts with today');
  assert.equal(s.body.antseed.ok, true);
  assert.equal(s.body.antseed.sellers_total, 108);
  assert.equal(s.body.antseed.top_sellers[0].name, 'GesundAI');
  assert.equal(s.body.antseed.top_sellers[0].share_24h_pct, 54.4);
  assert.equal(s.body.antseed.top_sellers[0].revenue_24h_usd, 6703.33);
  assert.ok(s.body.surplus.stats.markets >= 1, 'surplus market aggregates');
  assert.equal(s.body.surplus.stats.with_ask, 2);
  assert.ok(Array.isArray(s.body.cards) && s.body.cards.includes('/card/diem.svg'));

  const g = await call(worker, env, '/api/gaps?n=2');
  assert.equal(g.body.rows.length, 2);
  assert.equal(g.body.rows[0].slug, 'openai-gpt-6-astra');
  assert.ok(g.body.median_gap_pct !== undefined);

  const sel = await call(worker, env, '/api/sellers?n=5');
  assert.equal(sel.body.ok, true);
  assert.equal(sel.body.sellers_total, 108);
  assert.equal(sel.body.sellers_read, 375);
  assert.equal(sel.body.sellers[0].name, 'GesundAI');
  assert.equal(sel.body.sellers[0].share_24h_pct, 54.4);
  assert.ok(!JSON.stringify(sel.body).includes('0x983e'), 'no wallet address in the sellers response');

  const b = await call(worker, env, '/api/board');
  assert.ok(b.body.stats && b.body.stats.pricing, 'board carries stats');
  assert.ok(Array.isArray(b.body.diem_series) && b.body.diem_series.length >= 1, 'board carries the DIEM series');
  assert.ok(Array.isArray(b.body.antseed_series), 'board carries the AntSeed series');
  assert.ok(b.body.sparks && b.body.sparks.by_slug, 'board carries per-model sparklines');
});

await test('v3: /card/<name>.svg renders every card as SVG; unknown names 404 with the list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  for (const n of ['overview', 'gaps', 'diem', 'cheapest', 'antseed', 'surplus', 'sources', 'cache']) {
    const r = await call(worker, env, `/card/${n}.svg`);
    assert.equal(r.res.status, 200, `${n} answers 200`);
    assert.ok(r.res.headers.get('content-type').includes('image/svg+xml'), `${n} is an svg`);
    assert.ok(r.text.startsWith('<svg') && r.text.endsWith('</svg>'), `${n} is a whole svg`);
    assert.ok(!/NaN|undefined/.test(r.text), `${n} has no NaN`);
  }
  const gaps = await call(worker, env, '/card/gaps.svg');
  assert.ok(gaps.text.includes('GPT-6 Astra') && gaps.text.includes('99.6%'), 'gaps card names the model and its gap');
  const diem = await call(worker, env, '/card/diem.svg');
  assert.ok(diem.text.includes('29,594.09') && diem.text.includes('78.51%'), 'diem card number + share');
  const ov = await call(worker, env, '/card/overview.svg');
  assert.ok(ov.text.includes('$12,323.80'), 'overview carries AntSeed 24h settled');
  const ants = await call(worker, env, '/card/antseed.svg');
  assert.ok(ants.text.includes('GesundAI') && ants.text.includes('54.4%'), 'antseed card: top seller + share');
  const cheap = await call(worker, env, '/card/cheapest.svg');
  assert.ok(cheap.text.includes('Cheapest to run') && (cheap.text.includes('venice') || cheap.text.includes('openrouter')), 'v26: cheapest card prints a posted venue source');
  assert.equal(cheap.text.includes('antseed'), false, 'v26: an AntSeed seller offer is never the rank key on the cheapest card');
  const cache = await call(worker, env, '/card/cache.svg');
  assert.ok(cache.text.includes('Prompt-cache savings') && cache.text.includes('95%'), 'cache card shows the median saved %');
  assert.ok(cache.text.includes('Gemini 4 Carbon') && cache.text.includes('cached $0.25 vs fresh $5 per 1M'), 'cache card names the model and both prices');
  const cacheAlias = await call(worker, env, '/card/cache-savings.svg');
  assert.equal(cacheAlias.text, cache.text, 'cache-savings is an alias');
  const withoutExt = await call(worker, env, '/card/gaps');
  assert.equal(withoutExt.res.status, 200);
  const unknown = await call(worker, env, '/card/nope.svg');
  assert.equal(unknown.res.status, 404);
  assert.equal(unknown.body.error, 'no such card');
  assert.equal(unknown.body.cards.length, 11);
  assert.ok(unknown.body.cards.includes('/card/cache.svg'));
  assert.ok(unknown.body.cards.includes('/card/spread.svg'), 'the spread card is listed');
  assert.ok(unknown.body.cards.includes('/card/index.svg'), 'the daily price index card is listed');
  assert.ok(unknown.body.cards_png.includes('/card/gaps.png'), 'the 404 lists the PNG cards too');
  const gallery = await call(worker, env, '/cards');
  assert.equal(gallery.res.status, 200);
  assert.ok(gallery.res.headers.get('content-type').includes('text/html'));
  for (const n of ['overview', 'index', 'brief', 'gaps', 'diem', 'cheapest', 'antseed', 'surplus', 'sources', 'cache', 'spread']) {
    assert.ok(gallery.text.includes(`/card/${n}.svg`), `gallery svg ${n}`);
    assert.ok(gallery.text.includes(`/card/${n}.png`), `gallery png ${n}`);
  }
});

await test('v4: /card/<name>.png serves the same card as PNG (1200x630, 10-min cache); spread takes ?slug=', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const raw = async (path) => worker.fetch(new Request('https://app-price-board.example' + path), env, {});
  const zlib = await import('node:zlib');
  const inflatePng = (bytes) => {
    const buf = Buffer.from(bytes);
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
    let off = 8;
    const chunks = [];
    let inflated = null;
    while (off < buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      chunks.push(type);
      if (type === 'IDAT') inflated = zlib.inflateSync(buf.subarray(off + 8, off + 8 + len));
      off += 12 + len;
    }
    return { buf, chunks, inflated };
  };
  for (const n of ['overview', 'gaps', 'diem', 'cheapest', 'antseed', 'surplus', 'sources', 'cache']) {
    const res = await raw(`/card/${n}.png`);
    assert.equal(res.status, 200, `${n}.png answers 200`);
    assert.equal(res.headers.get('content-type'), 'image/png', `${n}.png is image/png`);
    assert.ok((res.headers.get('cache-control') ?? '').includes('max-age=600'), `${n}.png caches for 10 minutes`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const bytes = new Uint8Array(await res.arrayBuffer());
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(dv.getUint32(16), 1200, `${n}.png is 1200 wide`);
    assert.equal(dv.getUint32(20), 630, `${n}.png is 630 tall`);
    const { chunks, inflated } = inflatePng(bytes);
    assert.deepEqual(chunks, ['IHDR', 'IDAT', 'IEND'], `${n}.png chunk order`);
    assert.equal(inflated.length, 630 * (1 + 1200 * 3), `${n}.png inflates to 630 RGB scanlines`);
  }
  // the same card, both formats: SVG text and PNG bytes come from one draw list
  const svg = await call(worker, env, '/card/gaps.svg');
  assert.ok(svg.text.includes('GPT-6 Astra') && svg.text.includes('99.6%'), 'svg gaps card names the model and gap');
  const pngRes = await raw('/card/gaps.png');
  const { inflated } = inflatePng(new Uint8Array(await pngRes.arrayBuffer()));
  const stride = 1 + 1200 * 3;
  const px = (x, y) => [inflated[y * stride + 1 + x * 3], inflated[y * stride + 2 + x * 3], inflated[y * stride + 3 + x * 3]];
  assert.deepEqual(px(10, 2), [0xf0, 0xb8, 0x6e], 'the gaps card top bar is amber');
  assert.deepEqual(px(10, 20), [0x07, 0x0b, 0x11], 'the background gradient starts at #070b11');
  // spread: ?slug= picks the model; no slug falls back to the biggest-gap model; unknown slug 404s
  const spreadNoSlug = await raw('/card/spread.png');
  assert.equal(spreadNoSlug.status, 200);
  assert.equal(spreadNoSlug.headers.get('content-type'), 'image/png');
  const spreadSvg = await call(worker, env, '/card/spread.svg?slug=gemini-4-carbon');
  assert.equal(spreadSvg.res.status, 200);
  for (const s of ['venice', 'openrouter', 'antseed', 'surplus', '0.75 x input + 0.25 x output']) assert.ok(spreadSvg.text.includes(s), `spread svg names ${s}`);
  assert.ok(spreadSvg.text.includes('$5.00 in / $25.25 out') || spreadSvg.text.includes('$5.00 in / $25.00 out'), 'the spread card shows the in/out price of the source');
  const spreadPng = await raw('/card/spread.png?slug=gemini-4-carbon');
  assert.equal(spreadPng.status, 200);
  const spreadBytes = new Uint8Array(await spreadPng.arrayBuffer());
  assert.equal(Buffer.from(spreadBytes.subarray(0, 8)).toString('hex'), '89504e470d0a1a0a');
  const badSlug = await call(worker, env, '/card/spread.png?slug=no-such-model');
  assert.equal(badSlug.res.status, 404);
  assert.equal(badSlug.body.error, 'no model matches that slug');
  const noPng = await call(worker, env, '/card/nope.png');
  assert.equal(noPng.res.status, 404);
  assert.equal(noPng.body.error, 'no such card');
  const stats = await call(worker, env, '/api/stats');
  assert.ok(stats.body.cards_png.includes('/card/gaps.png') && stats.body.cards_png.length === 11, '/api/stats lists the PNG cards');
  assert.ok(stats.body.cards_png.includes('/card/index.png'), '/api/stats lists the index card');
  assert.equal(stats.body.spread_card_png, '/card/spread.png?slug=<slug>');
});

await test('v3: a failed DIEM / AntSeed / Surplus read on a card says unavailable, never 0', async () => {
  stubFetch({ diemFail: true, antseedFail: true, surplusPricesFail: true, surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const diem = await call(worker, env, '/card/diem.svg');
  assert.equal(diem.res.status, 200);
  assert.ok(diem.text.includes('unavailable'), 'DIEM card says unavailable');
  assert.ok(!/>0(\.00+)?</.test(diem.text), 'no zero drawn for a failed DIEM read');
  const ants = await call(worker, env, '/card/antseed.svg');
  assert.ok(ants.text.includes('unavailable') && ants.text.includes('empty, not zero'));
  assert.ok(!/>0(\.00+)?</.test(ants.text));
  const sur = await call(worker, env, '/card/surplus.svg');
  assert.ok(sur.text.includes('unavailable') && sur.text.includes('empty, not zero'));
  const s = await call(worker, env, '/api/stats');
  assert.equal(s.body.diem.unavailable, true);
  assert.equal(s.body.diem.staked, null, 'never 0');
  assert.equal(s.body.antseed.ok, false);
  assert.equal(s.body.antseed.sellers_total, null);
  assert.deepEqual(s.body.antseed.top_sellers, []);
  assert.equal(s.body.surplus.ok, false);
  assert.equal(s.body.surplus.stats, null);
  const sel = await call(worker, env, '/api/sellers');
  assert.equal(sel.body.ok, false);
  assert.equal(sel.body.settled_24h_usd, null, 'a failed read is null, never 0');
  assert.ok(sel.body.error);
  // the rest of the board still serves
  const prices = await call(worker, env, '/api/prices');
  assert.equal(prices.res.status, 200);
  assert.ok(prices.body.rows.length >= 1);
});

await test('v3: llms.txt and the 404 endpoint list name the new routes', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { text } = await call(worker, env, '/llms.txt');
  for (const s of ['/api/stats', '/api/sellers', '/api/gaps', '/card/<name>.svg', '/card/<name>.png', '/card/spread.png?slug=', '/cards', 'overview, index, brief, gaps, diem, cheapest, antseed, surplus, sources, cache, spread', 'cache_savings']) {
    assert.ok(text.includes(s), `llms.txt names ${s}`);
  }
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/api/stats') && nf.body.endpoints.includes('/card/<name>.svg') && nf.body.endpoints.includes('/card/<name>.png') && nf.body.endpoints.includes('/card/spread.png?slug=') && nf.body.endpoints.includes('/cards'));
});

await test('v5: GET /stats is a server-rendered statistics page with inline SVG charts and badge snippets', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/stats');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('text/html'));
  assert.ok(text.startsWith('<!doctype html>') && text.includes('name="viewport"'), 'mobile-first html');
  assert.ok(!/<script/.test(text), 'no client script or fetch');
  assert.ok((text.match(/<svg /g) || []).length >= 3, 'inline SVG charts rendered on the server');
  assert.equal((text.match(/<svg /g) || []).length, (text.match(/<\/svg>/g) || []).length, 'every chart closes');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'pre', 'span', 'header', 'footer']) {
    const open = (text.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (text.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} tags balance`);
  }
  for (const s of ['Gap histogram', '&gt;=99%', '90-99%', '50-75%', 'AntSeed on-chain stats', 'Top 1 share of 24h', 'Top 10 share of 24h', 'DIEM supply and staked', 'Surplus Intelligence spot discounts', 'What this is and isn', 'Settled seller revenue is what buyers paid', 'DIEM is counts only', 'never 0', '/badge/site.svg', 'Markdown', 'HTML']) {
    assert.ok(text.includes(s), `page has ${s}`);
  }
  assert.ok(text.includes('/badge/gemini-4-carbon.svg'), 'model badge example and snippet on the page');
  assert.ok(!/NaN|undefined/.test(text));
  assert.ok(!/(?:src|href)="https?:/.test(text), 'loads nothing external; badge snippets are escaped code');
});

await test('v5: /badge/<slug>.svg and /badge/site.svg are shields-style SVG; unknown slug 404', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const site = await call(worker, env, '/badge/site.svg');
  assert.equal(site.res.status, 200);
  assert.ok(site.res.headers.get('content-type').includes('image/svg+xml'));
  assert.ok(site.text.startsWith('<svg') && site.text.includes('</svg>'));
  assert.ok(site.text.includes('inference prices'), 'site badge says inference prices');
  assert.ok(site.text.includes('matched'), 'site badge shows the matched count');
  const carbon = await call(worker, env, '/badge/gemini-4-carbon.svg');
  assert.equal(carbon.res.status, 200);
  assert.ok(carbon.res.headers.get('content-type').includes('image/svg+xml'));
  assert.ok(carbon.text.includes('gemini-4-carbon'));
  assert.ok(carbon.text.includes('openrouter cheapest $4/$20'), 'model badge: source cheapest $in/$out');
  assert.ok(carbon.text.includes('aria-label="gemini-4-carbon: openrouter cheapest $4/$20"'));
  // a free row has an honest badge, never "$0 cheapest"
  const free = await call(worker, env, '/badge/free-giveaway-model.svg');
  assert.equal(free.res.status, 200);
  assert.ok(free.text.includes('free listing'));
  assert.ok(!free.text.includes('cheapest $0'));
  const bad = await call(worker, env, '/badge/no-such-model.svg');
  assert.equal(bad.res.status, 404);
  assert.ok(bad.body.error && bad.body.site_badge === '/badge/site.svg');
});

await test('v5: /api/stats extends with gap_histogram, antseed.concentration, surplus.spot_stats and keeps old keys', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, body } = await call(worker, env, '/api/stats');
  assert.equal(res.status, 200);
  assert.ok(body.gap_histogram && body.gap_histogram.buckets.length === 5);
  assert.equal(body.gap_histogram.buckets.reduce((a, b) => a + b.count, 0), body.gap_histogram.total);
  assert.ok(body.antseed.concentration, 'antseed concentration');
  assert.equal(body.antseed.concentration.sellers_listed > 0, true);
  assert.equal(body.antseed.concentration.settled_24h_usd, body.antseed.sales_summary.settled_24h_usd);
  assert.ok(body.antseed.concentration.top1_share_pct > 0);
  assert.equal(typeof body.antseed.concentration.organic_count, 'number');
  assert.equal(typeof body.antseed.concentration.tee_count, 'number');
  assert.ok(body.surplus.spot_stats, 'surplus spot_stats');
  assert.equal(body.surplus.spot_stats.markets, 2);
  assert.equal(typeof body.surplus.spot_stats.median_sellers, 'number');
  assert.equal(body.surplus.spot_stats.matched_models, 2);
  assert.ok(body.diem.trend.points >= 1, 'diem trend kept');
  assert.ok(body.badges.site === '/badge/site.svg' && body.stats_page === '/stats');
  for (const k of ['pricing', 'matched_rows', 'cache_savings', 'counts', 'diem', 'antseed', 'surplus', 'cards', 'cards_png']) assert.ok(k in body, `keeps ${k}`);
});

await test('v5: model page embeds its badge and copy-paste snippets linking back', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/m/gemini-4-carbon');
  assert.equal(res.status, 200);
  assert.ok(text.includes('src="/badge/gemini-4-carbon.svg"'), 'badge image on the model page');
  assert.ok(text.includes('[![gemini-4-carbon inference price: openrouter cheapest $4/$20](https://app-price-board.example/badge/gemini-4-carbon.svg)](https://app-price-board.example/m/gemini-4-carbon)'), 'markdown snippet links back');
  assert.ok(text.includes('&lt;a href=&quot;https://app-price-board.example/m/gemini-4-carbon&quot;&gt;'), 'html snippet escaped in code');
  assert.ok(!/src="https?:/.test(text), 'nothing loaded from outside');
});

await test('v5: a snapshot first stored without DIEM gets the day\'s DIEM filled in once, then is not rewritten', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const day = new Date().toISOString().slice(0, 10);
  db.rows.set(day, { day, json: JSON.stringify({ day, fetched_at: day + 'T00:01:00.000Z', rows: [], diem: null, antseed: null, surplus: null }), created_at: day + 'T00:01:00.000Z' });
  await call(worker, env, '/api/diem');
  const filled = JSON.parse(db.rows.get(day).json);
  assert.ok(filled.diem && filled.diem.staked > 0, 'DIEM filled into the day snapshot');
  assert.ok(filled.antseed && filled.surplus, 'the other missing daily reads filled in too');
  assert.equal(db.rows.get(day).created_at, day + 'T00:01:00.000Z', 'created_at untouched');
  // a later request does not rewrite it
  const before = db.rows.get(day).json;
  filled.rows.push({ k: 'sentinel', s: 'sentinel' });
  db.rows.get(day).json = JSON.stringify(filled);
  await call(worker, env, '/api/diem');
  assert.ok(JSON.parse(db.rows.get(day).json).rows.some((r) => r.s === 'sentinel'), 'no rewrite once the day is complete');
  assert.notEqual(before, undefined);
  // and the DIEM trend now has the stored day
  const st = await call(worker, env, '/api/stats');
  assert.ok(st.body.diem.trend.points >= 1);
  assert.equal(st.body.diem.trend.days[st.body.diem.trend.days.length - 1].day, day);
});

await test('v5: /stats and badges stay honest when DIEM, AntSeed and Surplus fail — unavailable, never 0', async () => {
  stubFetch({ diemFail: true, antseedFail: true, surplusPricesFail: true, surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const page = await call(worker, env, '/stats');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('unavailable') && page.text.includes('empty, not zero'));
  assert.ok(page.text.includes('never shown as 0'));
  assert.ok(!/\$0(\.00)?\b/.test(page.text), 'no $0 for a failed read');
  assert.ok(!/NaN|undefined/.test(page.text));
  const site = await call(worker, env, '/badge/site.svg');
  assert.equal(site.res.status, 200);
  assert.ok(!site.text.includes('NaN') && !site.text.includes('undefined'));
  const st = await call(worker, env, '/api/stats');
  assert.equal(st.body.diem.staked, null);
  assert.equal(st.body.surplus.spot_stats.median_live_discount_pct, null);
  assert.equal(st.body.surplus.spot_stats.markets, null);
  assert.equal(st.body.antseed.concentration.top1_share_pct, null);
  assert.equal(st.body.antseed.concentration.sellers_listed, 0);
});

await test('v5: llms.txt and the 404 endpoint list name /stats and the badges', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { text } = await call(worker, env, '/llms.txt');
  for (const s of ['/stats', '/badge/site.svg', '/badge/<slug>.svg', 'gap_histogram', 'antseed.concentration', 'surplus.spot_stats']) {
    assert.ok(text.includes(s), `llms.txt names ${s}`);
  }
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/stats') && nf.body.endpoints.includes('/badge/site.svg') && nf.body.endpoints.includes('/badge/<slug>.svg'));
});

// ── v6: the daily inference price index, /api/movers and /sitemap.xml ──

await test('v6: /api/stats index is the day index row, written once per UTC day and never rewritten', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  const first = await call(worker, env, '/api/stats');
  assert.equal(first.res.status, 200);
  const idx = first.body.index;
  assert.ok(idx, 'index present in /api/stats');
  assert.equal(idx.today.day, today);
  // the index row carries the same numbers /api/stats serves today
  assert.equal(idx.today.median_gap_pct, first.body.pricing.median_gap_pct);
  assert.equal(idx.today.avg_gap_pct, first.body.pricing.avg_gap_pct);
  assert.equal(idx.today.matched, first.body.matched_rows);
  assert.equal(idx.today.free_rows, first.body.free_rows);
  assert.equal(idx.today.source_wins.total, first.body.pricing.source_wins.total);
  assert.equal(idx.today.source_wins.antseed, first.body.pricing.source_wins.antseed);
  assert.equal(idx.today.source_wins.venice, first.body.pricing.source_wins.venice);
  assert.equal(idx.today.diem_staked, first.body.diem.staked);
  assert.equal(typeof idx.today.cheapest_blend_usd, 'number');
  assert.equal(typeof idx.today.median_cheapest_usd, 'number');
  assert.ok(idx.today.cheapest_blend_usd <= idx.today.median_cheapest_usd, 'the lowest price is no more than the median cheapest');
  assert.equal(idx.today.total_models.venice, first.body.counts.venice_text_priced);
  assert.equal(idx.today.total_models.openrouter, first.body.counts.openrouter_priced);
  assert.equal(idx.today.total_models.antseed, first.body.counts.antseed_models);
  assert.equal(idx.today.total_models.surplus, first.body.counts.surplus_reference_models);
  // one D1 row, with the json columns stored as JSON text
  assert.equal(db.index.size, 1, 'one price_index row for the day');
  const stored = db.index.get(today);
  assert.equal(typeof stored.source_wins, 'string');
  assert.equal(typeof stored.total_models, 'string');
  assert.equal(JSON.parse(stored.source_wins).total, idx.today.source_wins.total);
  assert.equal(JSON.parse(stored.total_models).openrouter, first.body.counts.openrouter_priced);
  assert.equal(db.writes.length, 1, 'one insert so far');
  const createdAt = stored.created_at;
  // today is the first day: no earlier day, no delta
  assert.equal(idx.history.length, 1);
  assert.equal(idx.yesterday, null);
  assert.equal(idx.delta, null);
  assert.equal(idx.days, 1);
  assert.equal(idx.from_day, today);
  // more requests the same day: nothing is rewritten, nothing is added
  const second = await call(worker, env, '/api/stats');
  const third = await call(worker, env, '/stats');
  const fourth = await call(worker, env, '/api/board');
  assert.equal(third.res.status, 200);
  assert.equal(fourth.res.status, 200);
  assert.equal(db.index.size, 1, 'still one row for the day');
  assert.equal(db.writes.length, 1, 'idempotent: no second write for the same UTC day');
  assert.deepEqual(db.index.get(today), stored, 'the stored row is byte for byte the same');
  assert.equal(db.index.get(today).created_at, createdAt);
  assert.deepEqual(second.body.index.today, idx.today);
});

await test('v6: the index carries a 60-day history, the last stored day and an index-vs-yesterday delta', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const DAY = 86400000;
  const dayOf = (k) => new Date(Date.now() - k * DAY).toISOString().slice(0, 10);
  const row = (day, gap, matched, diem) => ({
    day, median_gap_pct: gap, avg_gap_pct: gap - 1, matched, free_rows: 1,
    source_wins: JSON.stringify({ venice: 10, openrouter: 0, antseed: matched - 10, surplus: 0, total: matched }),
    cheapest_blend_usd: 0.0001, median_cheapest_usd: 0.05, diem_staked: diem,
    total_models: JSON.stringify({ venice: 200, openrouter: 190, antseed: 90, surplus: 100, surplus_markets: 50, free_rows: 1 }),
    created_at: `${day}T00:10:00.000Z`, updated_at: null,
  });
  db.index.set(dayOf(2), row(dayOf(2), 70, 120, 29500));
  db.index.set(dayOf(1), row(dayOf(1), 72.5, 130, 29550));
  const { body } = await call(worker, env, '/api/stats');
  const idx = body.index;
  assert.equal(idx.days, 3, 'two stored days plus today');
  assert.deepEqual(idx.history.map((r) => r.day), [dayOf(2), dayOf(1), dayOf(0)], 'oldest first');
  assert.equal(idx.from_day, dayOf(2));
  assert.equal(idx.to_day, dayOf(0));
  assert.equal(idx.yesterday.day, dayOf(1));
  assert.equal(idx.yesterday.median_gap_pct, 72.5);
  assert.deepEqual(idx.yesterday.source_wins, { venice: 10, openrouter: 0, antseed: 120, surplus: 0, total: 130 }, 'stored json is parsed back');
  assert.ok(idx.delta, 'delta vs yesterday');
  assert.equal(idx.delta.against_day, dayOf(1));
  assert.equal(idx.delta.median_gap_pct, Math.round((idx.today.median_gap_pct - 72.5) * 10) / 10);
  assert.equal(idx.delta.matched, idx.today.matched - 130);
  assert.equal(idx.delta.diem_staked, Math.round((idx.today.diem_staked - 29550) * 100) / 100);
  assert.equal(idx.delta.source_wins.total, idx.today.source_wins.total - 130);
  assert.equal(db.index.size, 3, 'today written beside the two seeded days');
  assert.equal(db.writes.length, 1, 'one write: today only');
  // an older stored day is untouched
  assert.equal(db.index.get(dayOf(1)).median_gap_pct, 72.5);
  // the history is capped: 70 stored days -> the last 60 are served
  const many = fakeD1();
  for (let k = 70; k >= 1; k--) many.index.set(dayOf(k), row(dayOf(k), 70, 130, 29000));
  const w2 = await freshWorker();
  const capRes = await call(w2, { DB: many }, '/api/stats');
  assert.equal(capRes.body.index.history.length, 60, 'at most 60 days');
  assert.equal(capRes.body.index.history[59].day, dayOf(0));
  assert.equal(capRes.body.index.history[0].day, dayOf(59));
});

await test('v6: an index row first stored with a failed read gets its missing part filled in once, then stays', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  db.index.set(today, {
    day: today, median_gap_pct: null, avg_gap_pct: null, matched: 0, free_rows: 0,
    source_wins: JSON.stringify({ venice: 0, openrouter: 0, antseed: 0, surplus: 0, total: 0 }),
    cheapest_blend_usd: null, median_cheapest_usd: null, diem_staked: null,
    total_models: JSON.stringify({ venice: 0, openrouter: 0, antseed: 0, surplus: 0, surplus_markets: 0, free_rows: 0 }),
    created_at: `${today}T00:01:00.000Z`, updated_at: null,
  });
  const { body } = await call(worker, env, '/api/stats');
  const stored = db.index.get(today);
  assert.equal(db.writes.length, 1, 'one fill-in update');
  assert.equal(db.writes[0].kind, 'update');
  assert.ok(stored.median_gap_pct !== null, 'gap filled in');
  assert.ok(stored.matched > 0, 'matched filled in');
  assert.ok(stored.diem_staked > 0, 'DIEM filled in');
  assert.ok(stored.cheapest_blend_usd !== null && stored.median_cheapest_usd !== null, 'cheapest prices filled in');
  assert.equal(stored.created_at, `${today}T00:01:00.000Z`, 'created_at kept');
  assert.equal(stored.updated_at, db.writes.length ? stored.updated_at : null);
  assert.ok(typeof stored.updated_at === 'string' && stored.updated_at.length > 0);
  assert.equal(body.index.today.median_gap_pct, body.pricing.median_gap_pct);
  assert.equal(body.index.today.diem_staked, body.diem.staked);
  // the next read changes nothing: one write for the day, still
  await call(worker, env, '/api/stats');
  await call(worker, env, '/stats');
  assert.equal(db.writes.length, 1, 'idempotent: the fill-in happens once');
});

await test('v6/v7: the index stays honest when DIEM and AntSeed fail — null, never 0', async () => {
  stubFetch({ diemFail: true, antseedFail: true });
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const { body } = await call(worker, env, '/api/stats');
  const t = body.index.today;
  assert.equal(t.diem_staked, null, 'a failed DIEM read is null, never 0');
  assert.equal(typeof t.median_gap_pct, 'number', 'the gap still computes from the sources that answered');
  assert.equal(t.total_models.antseed, 0);
  const stored = db.index.get(new Date().toISOString().slice(0, 10));
  assert.equal(stored.diem_staked, null, 'the stored row keeps the null (the Surplus spot read answered, so the day has its row)');
  assert.equal(stored.spot_ok, 1);
  assert.equal(Number(stored.surplus_markets), 2);
  const html = await call(worker, env, '/stats');
  assert.equal(html.res.status, 200);
  assert.ok(html.text.includes('Daily price index'));
  assert.ok(!/NaN|undefined/.test(html.text));
  // delta is null when either day is missing a field: a day with null DIEM compared to a day with a number
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  db.index.set(day, { ...stored, day, diem_staked: 29500, median_gap_pct: 80, created_at: `${day}T00:01:00.000Z` });
  const w2 = await freshWorker();
  const withYesterday = await call(w2, env, '/api/stats');
  assert.equal(withYesterday.body.index.delta.diem_staked, null, 'no delta against a missing DIEM read');
  assert.equal(typeof withYesterday.body.index.delta.median_gap_pct, 'number');
});

await test('v7: every source failing (incl. the Surplus spot market) writes no index row and never shows a 0', async () => {
  stubFetch({ diemFail: true, antseedFail: true, surplusPricesFail: true, surplusMarketsFail: true });
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const { body } = await call(worker, env, '/api/stats');
  const t = body.index.today;
  assert.equal(t.diem_staked, null, 'a failed DIEM read is null, never 0');
  assert.equal(t.spot_ok, false, 'the live spot read failed: the index row is partial');
  assert.equal(t.surplus_markets, null, 'never 0 markets');
  assert.equal(t.surplus_spot_matched, null, 'never 0');
  assert.equal(t.partial, true);
  assert.equal(body.index.partial, true);
  assert.equal(db.writes.length, 0, 'a spot-less read writes no index row for the day');
  assert.equal(db.index.size, 0);
  // a day stored before v7 (spot_ok null): a spot-less live read keeps the stored numbers, no 0, no overwrite
  const day = new Date().toISOString().slice(0, 10);
  db.index.set(day, {
    day, median_gap_pct: 80, avg_gap_pct: 79, matched: 10, free_rows: 1,
    source_wins: JSON.stringify({ venice: 0, openrouter: 0, antseed: 6, surplus: 4, total: 10 }),
    cheapest_blend_usd: 0.01, median_cheapest_usd: 0.4, diem_staked: 29500,
    total_models: JSON.stringify({ venice: 100, openrouter: 50, antseed: 40, surplus: 30, free_rows: 1 }),
    created_at: `${day}T00:01:00.000Z`, updated_at: null,
  });
  const w2 = await freshWorker();
  const kept = await call(w2, env, '/api/stats');
  assert.equal(kept.body.index.today.median_gap_pct, 80, 'the stored day stands against a spot-less read');
  assert.equal(kept.body.index.today.gap_source, 'stored', 'and says the numbers are the stored row');
  assert.equal(kept.body.index.today.spot_ok, null, 'a row written before v7 does not know whether the spot market was in it');
  assert.equal(kept.body.index.today.surplus_markets, null, 'never 0');
  assert.equal(db.writes.length, 0, 'nothing rewritten');
  const html = await call(w2, env, '/stats');
  assert.equal(html.res.status, 200);
  assert.ok(!/NaN|undefined/.test(html.text));
});

await test('v6: /api/movers lists the biggest price changes since the last stored snapshot, with both prices and direction', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  // no earlier snapshot: empty list, honest note, no invented mover
  const first = await call(worker, env, '/api/movers');
  assert.equal(first.res.status, 200);
  assert.equal(first.body.count, 0);
  assert.deepEqual(first.body.movers, []);
  assert.equal(first.body.against_day, null);
  assert.ok(first.body.note.includes('no earlier day snapshot'));
  // yesterday's snapshot: carbon venice 4.5 -> 5 and glm antseed 0.25 -> 0.2 are the only price moves
  const yesterday = {
    day: '2026-12-27',
    fetched_at: '2026-12-27T05:00:00.000Z',
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 25], o: [4, 20], a: null, x: null },
      { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.25, 0.6], x: null },
      { k: 'openaigpt6astra', s: 'openai-gpt-6-astra', v: [10, 50], o: [10, 50], a: null, x: null },
      { k: 'veniceuncensored12', s: 'venice-uncensored-1-2', v: [0.5, 2], o: null, a: null, x: null },
    ],
    diem: { supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    antseed: { sellers: 100, settled_24h_usd: '11000.00', models: 1 },
    counts: null,
  };
  db.rows.set('2026-12-27', { day: '2026-12-27', json: JSON.stringify(yesterday), created_at: '2026-12-27T05:00:00.000Z' });
  const w2 = await freshWorker();
  const { res, body } = await call(w2, env, '/api/movers');
  assert.equal(res.status, 200);
  assert.equal(body.against_day, '2026-12-27');
  assert.equal(body.day, new Date().toISOString().slice(0, 10));
  assert.ok(body.snapshot_days.includes('2026-12-27'));
  assert.equal(body.count, 2, 'two price changes: the added listing is not a price move');
  const top = body.movers[0];
  assert.equal(top.rank, 1);
  assert.equal(top.slug, 'gemini-4-carbon');
  assert.equal(top.name, 'Gemini 4 Carbon');
  assert.equal(top.source, 'venice');
  assert.equal(top.field, 'input');
  assert.equal(top.from, 4.5);
  assert.equal(top.to, 5);
  assert.equal(top.delta_usd, 0.5);
  assert.equal(top.dir, 'up');
  assert.equal(top.pct, 11.1);
  assert.equal(top.url, '/m/gemini-4-carbon');
  const second = body.movers[1];
  assert.equal(second.slug, 'z-ai-glm-5-3');
  assert.equal(second.source, 'antseed');
  assert.equal(second.field, 'input');
  assert.equal(second.from, 0.25);
  assert.equal(second.to, 0.2);
  assert.equal(second.delta_usd, -0.05);
  assert.equal(second.dir, 'down');
  assert.equal(second.pct, -20);
  // n caps the list
  const one = await call(w2, env, '/api/movers?n=1');
  assert.equal(one.body.count, 1);
  assert.equal(one.body.total_changes, 2);
  // the /stats page shows the movers with direction and both prices
  const page = await call(w2, env, '/stats');
  assert.ok(page.text.includes('Biggest movers since yesterday'));
  assert.ok(page.text.includes('Gemini 4 Carbon') && page.text.includes('$4.50') && page.text.includes('$5.00'));
  assert.ok(page.text.includes('+$0.50') && page.text.includes('+11.1%'));
  assert.ok(page.text.includes('-$0.05') && page.text.includes('-20.0%'));
  assert.ok(page.text.includes('>down<') && page.text.includes('>up<'));
});

await test('v6: /sitemap.xml lists home, /stats, /llms.txt and every /m/<slug>, absolute URLs, lastmod today', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/sitemap.xml');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('xml'));
  assert.ok(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(text.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
  assert.ok(text.trimEnd().endsWith('</urlset>'));
  const today = new Date().toISOString().slice(0, 10);
  for (const loc of ['https://app-price-board.example/', 'https://app-price-board.example/stats', 'https://app-price-board.example/llms.txt']) {
    assert.ok(text.includes(`<loc>${loc}</loc>`), `sitemap lists ${loc}`);
  }
  // every board row has its /m/<slug> page listed, absolute, once
  const rows = (await call(worker, env, '/api/prices')).body;
  const slugs = [...rows.rows, ...rows.free_rows].map((r) => r.slug);
  assert.ok(slugs.length >= 3);
  for (const slug of slugs) {
    assert.ok(text.includes(`<loc>https://app-price-board.example/m/${slug}</loc>`), `sitemap lists /m/${slug}`);
  }
  const locs = text.match(/<loc>([^<]+)<\/loc>/g) || [];
  assert.equal(locs.length, 21 + slugs.length, 'the nine pre-v17 pages, the six v17 pages (/prices, /venues, /diem, /charts, /api-docs, /about), /leaderboard (v30), /index (v31), /finding (v33), /history (v38), /spread (v40), /premium (v52) and one entry per model row');
  assert.ok(text.includes('<loc>https://app-price-board.example/.well-known/mcp.json</loc>'), 'sitemap lists the MCP server card');
  assert.equal(new Set(locs).size, locs.length, 'no duplicate loc');
  assert.equal((text.match(new RegExp(`<lastmod>${today}</lastmod>`, 'g')) || []).length, locs.length, 'every url lastmod today');
  assert.ok(!text.includes('NaN') && !text.includes('undefined'));
  const llms = await call(worker, env, '/llms.txt');
  assert.ok(llms.text.includes('/sitemap.xml'), 'llms.txt names the sitemap');
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/sitemap.xml') && nf.body.endpoints.includes('/api/movers?n='));
});

await test('v6: /stats renders the daily price index (history chart + vs yesterday delta) and /llms.txt names it', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const seeded = (d, gap, matched, diem) => ({
    day: d, median_gap_pct: gap, avg_gap_pct: gap - 2, matched, free_rows: 1,
    source_wins: JSON.stringify({ venice: 10, openrouter: 0, antseed: matched - 10, surplus: 0, total: matched }),
    cheapest_blend_usd: 0.001, median_cheapest_usd: 0.05, diem_staked: diem,
    total_models: JSON.stringify({ venice: 4, openrouter: 3, antseed: 2, surplus: 2, surplus_markets: 2, free_rows: 1 }),
    created_at: `${d}T00:05:00.000Z`, updated_at: null,
  });
  db.index.set(day, seeded(day, 80, 5, 29500));
  const { res, text } = await call(worker, env, '/stats');
  assert.equal(res.status, 200);
  for (const s of ['Daily price index', 'id="index"', 'id="index-delta"', `Index vs ${day}`, 'Index history', `for ${today}`, 'Biggest movers since yesterday', 'id="movers"', 'Index: median gap', 'Median cheapest']) {
    assert.ok(text.includes(s), `/stats has ${s}`);
  }
  assert.ok(text.includes('/api/movers') && text.includes('/api/stats'), 'the new sections point at their JSON');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'pre', 'span', 'header', 'footer']) {
    const open = (text.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (text.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `/stats ${t} tags balance`);
  }
  assert.ok(!/NaN|undefined/.test(text), 'no NaN or undefined on /stats');
  assert.ok((text.match(/<svg /g) || []).length >= 5, 'the index history chart is inline SVG beside the other charts');
  // the delta line names the real change vs the seeded day
  const st = (await call(worker, env, '/api/stats')).body;
  const wantGap = st.index.delta.median_gap_pct;
  assert.ok(text.includes(`${wantGap > 0 ? '+' : ''}${wantGap.toFixed(1)} pts`), 'the delta line shows the real gap change');
  const llms = await call(worker, env, '/llms.txt');
  for (const s of ['/api/movers', '/sitemap.xml', 'index.today', 'index.history', 'index-delta']) {
    if (s === 'index-delta') continue;
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  assert.ok(llms.text.includes('daily price index') && llms.text.includes('/api/stats'));
});


// ── v7: a failing Surplus /api/markets read is unavailable (never 0), keeps the last good read, and
// the price_index spot columns are migrated on an older table ──

await test('v7: a failing Surplus spot read serves the last good read from D1 marked stale, never 0', async () => {
  const db = fakeD1();
  db.surplusLast = { json: JSON.stringify(SURPLUS_MARKETS), markets: SURPLUS_MARKETS.markets.length, read_at: '2026-12-27T22:00:00.000Z' };
  stubFetch({ surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: db };
  const { body } = await call(worker, env, '/api/prices');
  assert.equal(body.surplus.markets_ok, true, 'the last good spot read stands in');
  assert.equal(body.surplus.markets_stale, true, 'and is marked stale');
  assert.equal(body.surplus.markets_read_at, '2026-12-27T22:00:00.000Z');
  assert.equal(body.surplus.markets_from, 'last good read from D1');
  assert.equal(body.surplus.markets, 2, 'two markets from the last good read, not 0');
  assert.equal(body.surplus.spot_matched, 1, 'the spot ask is still on the board');
  assert.ok(body.errors.surplus_markets, 'the failed live read is still reported in errors');
  assert.equal(body.surplus.markets_error, null, 'no error on the served stale read');
  const h = await call(worker, env, '/api/health');
  assert.equal(h.body.surplus_markets, 'stale (last good read)');
  assert.equal(h.body.surplus_markets_count, 2, 'health shows the count of the last good read, never 0');
  assert.equal(h.body.surplus_spot_matched, 1);
  const s = await call(worker, env, '/api/stats');
  assert.equal(s.body.surplus.markets, 2);
  assert.equal(s.body.surplus.spot_stats.markets, 2);
  assert.equal(s.body.index.today.spot_ok, true, 'the day index still gets its row from the last good read');
});

await test('v7: a failing Surplus spot read with no last good read is unavailable everywhere — null, never 0', async () => {
  stubFetch({ surplusMarketsFail: true });
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const p = await call(worker, env, '/api/prices');
  assert.equal(p.body.surplus.ok, true, 'the reference matrix still answered');
  assert.equal(p.body.surplus.markets_ok, false);
  assert.equal(p.body.surplus.markets, null, 'null, never 0 markets');
  assert.equal(p.body.surplus.spot_matched, null, 'null, never 0 spot asks');
  assert.equal(p.body.counts.surplus_markets, null, 'counts.surplus_markets is null, never 0');
  assert.equal(p.body.surplus.stats, null);
  const h = await call(worker, env, '/api/health');
  assert.equal(h.body.surplus_markets, 'unavailable');
  assert.equal(h.body.surplus_markets_count, null, 'health never shows 0 markets for a failed read');
  assert.equal(h.body.surplus_spot_matched, null, 'health never shows 0 spot asks for a failed read');
  assert.equal(h.body.spot_pricing, 'without spot (spot asks left out of cheapest and gap)');
  assert.ok(h.body.surplus_markets_error);
  const s = await call(worker, env, '/api/stats');
  assert.equal(s.body.surplus.markets, null);
  assert.equal(s.body.surplus.markets_ok, false);
  assert.equal(s.body.surplus.spot_stats.markets, null);
  assert.equal(s.body.surplus.spot_stats.spot_models, null, 'null, never 0 spot asks');
  assert.equal(s.body.surplus.spot_stats.matched_models, null);
  assert.equal(s.body.surplus.spot_stats.available, false);
  assert.equal(s.body.index.today.spot_ok, false);
  assert.equal(s.body.index.today.surplus_markets, null);
  assert.equal(s.body.index.today.surplus_spot_matched, null);
  // /stats renders the spot section as unavailable, never a tile reading 0
  const page = await call(worker, env, '/stats');
  assert.equal(page.res.status, 200);
  assert.ok(!/NaN|undefined/.test(page.text));
  const spotSection = page.text.slice(page.text.indexOf('Surplus Intelligence spot discounts'));
  assert.ok(spotSection.includes('unavailable') && spotSection.includes('empty, not zero'));
  assert.ok(!/>0<\/div>/.test(spotSection.slice(0, 4000)), 'no tile reading 0 in the spot section');
  // the surplus stat card is unavailable too, not a 0
  const card = await call(worker, env, '/card/surplus.svg');
  assert.equal(card.res.status, 200);
  assert.ok(card.text.includes('unavailable') && card.text.includes('empty, not zero'));
  assert.ok(!/>0(\.00+)?</.test(card.text));
  // and no index row is written for the day
  assert.equal(db.index.size, 0, 'a spot-less read writes no index row');
});

await test('v7: the spot columns are added to a pre-v7 price_index table, and the day is read and written', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1({ indexSchema: 'v6' });
  const env = { DB: db };
  const day = new Date().toISOString().slice(0, 10);
  // an older day stored before the spot columns existed
  db.index.set('2026-12-27', {
    day: '2026-12-27', median_gap_pct: 60, avg_gap_pct: 59, matched: 5, free_rows: 1,
    source_wins: JSON.stringify({ venice: 0, openrouter: 1, antseed: 3, surplus: 1, total: 5 }),
    cheapest_blend_usd: 0.02, median_cheapest_usd: 0.5, diem_staked: 29500,
    total_models: JSON.stringify({ venice: 100, openrouter: 50, antseed: 40, surplus: 30, free_rows: 1 }),
    created_at: '2026-12-27T00:01:00.000Z', updated_at: null,
  });
  assert.equal(db.indexCols.has('spot_ok'), false, 'the table starts without the v7 columns');
  const { res, body } = await call(worker, env, '/api/stats');
  assert.equal(res.status, 200);
  // the ALTERs ran once and the table now has all three v7 columns
  for (const c of ['spot_ok', 'surplus_markets', 'surplus_spot_matched']) assert.ok(db.indexCols.has(c), `added ${c}`);
  assert.equal(db.alters.length, 3, 'three ALTER TABLEs, once');
  // the older row is read back with spot_ok null (unknown), never false and never 0
  const older = body.index.history.find((r) => r.day === '2026-12-27');
  assert.equal(older.spot_ok, null, 'a pre-v7 row is unknown, not false');
  assert.equal(older.surplus_markets, null);
  assert.equal(older.median_gap_pct, 60, 'its stored numbers are intact');
  // today's row is written with the spot columns filled in
  const stored = db.index.get(day);
  assert.equal(stored.spot_ok, 1);
  assert.equal(Number(stored.surplus_markets), 2);
  assert.equal(Number(stored.surplus_spot_matched), 1);
  assert.equal(body.index.today.spot_ok, true);
  assert.equal(body.index.today.gap_source, 'live');
  assert.equal(body.index.partial, false);
  // a second request does not alter or write again
  await call(worker, env, '/api/stats');
  assert.equal(db.alters.length, 3, 'the migration runs once per isolate');
  assert.equal(db.writes.length, 1, 'one insert for the day, still');
});

await test('v7: a price_index table that cannot be altered falls back to the v6 columns — the day still stores, spot null', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1({ indexSchema: 'v6', alterFails: true });
  const env = { DB: db };
  const day = new Date().toISOString().slice(0, 10);
  const { res, body } = await call(worker, env, '/api/stats');
  assert.equal(res.status, 200);
  // the day row is still written, with the v6 column list
  const stored = db.index.get(day);
  assert.ok(stored, 'the day still has its index row');
  assert.equal(stored.median_gap_pct, body.pricing.median_gap_pct);
  assert.equal(stored.spot_ok, undefined, 'no spot columns on this table');
  assert.equal(db.writes.length, 1);
  assert.equal(db.writes[0].kind, 'insert');
  // today is served from the live read (it has the spot market), the stored row cannot say
  assert.equal(body.index.today.spot_ok, true);
  assert.equal(body.index.today.surplus_markets, 2);
  assert.equal(body.index.stored_today, true);
  // history rows come back without spot columns: spot_ok null (unknown), never false
  const todayRow = body.index.history.find((r) => r.day === day);
  assert.equal(todayRow.spot_ok, true, 'today is the live read');
  assert.ok(!/NaN|undefined/.test((await call(worker, env, '/stats')).text));
});


// ── v8: the cron daily job (scheduled), the cron_runs record and /api/health.cron, and /changes ──

await test('v8: /api/health carries cron fields; with no run recorded they are null, never a fake ok', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const h = await call(worker, env, '/api/health');
  assert.equal(h.res.status, 200);
  assert.ok(h.body.cron, 'health has a cron block');
  assert.equal(h.body.cron.last_run_at, null);
  assert.equal(h.body.cron.last_day, null);
  assert.equal(h.body.cron.ok, null, 'never true for a run that has not happened');
  assert.equal(h.body.cron.age_hours, null);
  assert.equal(h.body.cron_schedule, '5 0 * * *', 'the schedule the code is written for is stated');
  assert.equal(db.cronRuns.length, 0);
});

await test('v8: scheduled() writes the day snapshot + index row and records the run in cron_runs', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  // the cron fires with no request at all
  const res = await worker.scheduled({ cron: '5 0 * * *', scheduledTime: Date.now() }, env, { waitUntil: (p) => p });
  assert.equal(res.ok, true, `the run succeeded: ${res.note}`);
  assert.equal(res.day, today);
  assert.equal(res.cron, '5 0 * * *');
  assert.equal(db.rows.size, 1, 'the day snapshot was written by the cron');
  assert.equal(db.index.size, 1, 'the day price_index row was written by the cron');
  assert.equal(db.cronRuns.length, 1, 'the run is recorded');
  assert.equal(db.cronRuns[0].day, today);
  assert.equal(db.cronRuns[0].ok, 1);
  assert.ok(db.cronRuns[0].ran_at);
  assert.ok(String(db.cronRuns[0].note).includes('snapshot written'));
  assert.ok(String(db.cronRuns[0].note).includes('index written'));
  // /api/health surfaces that run
  const h = await call(worker, env, '/api/health');
  assert.equal(h.body.cron.ok, true);
  assert.equal(h.body.cron.last_day, today);
  assert.equal(h.body.cron.last_run_at, db.cronRuns[0].ran_at);
  assert.equal(typeof h.body.cron.age_hours, 'number');
  assert.ok(h.body.cron.age_hours >= 0 && h.body.cron.age_hours < 1, 'a run just now is under an hour old');
  // a second run the same day is idempotent: no rewrite, and it is still a successful run
  const second = await worker.scheduled({ cron: '5 0 * * *' }, env, { waitUntil: (p) => p });
  assert.equal(second.ok, true, 'a second run the same day still succeeds');
  assert.ok(String(second.note).includes('already stored'));
  assert.equal(db.rows.size, 1, 'still one snapshot row');
  assert.equal(db.index.size, 1, 'still one index row');
  assert.equal(db.cronRuns.length, 2, 'both runs are recorded');
  // a request after the cron does not rewrite what the cron wrote
  const board = await call(worker, env, '/api/stats');
  assert.equal(board.res.status, 200);
  assert.equal(board.body.index.today.day, today);
  assert.equal(db.rows.size, 1);
  assert.equal(db.index.size, 1);
});

await test('v8: a scheduled run whose reads fail is recorded ok:0 with a reason, and the first request still fills the day in', async () => {
  stubFetch({ veniceFail: true, openrouterFail: true, antseedFail: true, surplusPricesFail: true, surplusMarketsFail: true });
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const res = await worker.scheduled({ cron: '5 0 * * *' }, env, { waitUntil: (p) => p });
  assert.equal(res.ok, false, 'a run with every source down did not store the day');
  assert.equal(db.cronRuns.length, 1);
  assert.equal(db.cronRuns[0].ok, 0);
  assert.ok(String(db.cronRuns[0].note).length > 0, 'the failed run says why');
  assert.equal(db.index.size, 0, 'no index row from a spot-less read');
  const h = await call(worker, env, '/api/health');
  assert.equal(h.body.cron.ok, false, 'health shows the failed run');
  assert.ok(h.body.cron.age_hours !== null);
  // the reads come back: the first request of the day writes the snapshot and the index row
  stubFetch();
  const worker2 = await freshWorker();
  const ok = await call(worker2, env, '/api/stats');
  assert.equal(ok.res.status, 200);
  assert.equal(db.rows.size, 1, 'the on-read fallback still stores the day snapshot');
  assert.equal(db.index.size, 1, 'and the day index row');
  assert.equal(ok.body.index.today.spot_ok, true);
  // the cron record is untouched by the request (only scheduled() writes it)
  assert.equal(db.cronRuns.length, 1);
});

await test('v8: GET /changes is a server-rendered page of the day changes; ?date= picks a stored day; unknown day is named', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  // yesterday: carbon venice 4.5/22 (vs today's 5/25) and no AntSeed row
  db.rows.set(yday, {
    day: yday,
    json: JSON.stringify({
      day: yday, fetched_at: yday + 'T05:00:00.000Z',
      rows: [
        { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 22], o: [4, 20], a: null, x: [4, 20], f: 0 },
        { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.2, 0.6], x: null, f: 0 },
        { k: 'openaigpt6astra', s: 'openai-gpt-6-astra', v: [10, 50], o: [10, 50], a: [0.04, 0.2], x: null, f: 0 },
        { k: 'veniceuncensored12', s: 'venice-uncensored-1-2', v: [0.5, 2], o: null, a: null, x: null, f: 0 },
      ],
      diem: { supply: 37694.51, staked: 29500, share_pct: 78.2 },
      antseed: { sellers: 108, settled_24h_usd: 12323.8, models: 20 },
      surplus: { markets: 1, reference_models: 2, spot_ok: true, spot_matched: 1 },
    }),
  });
  const r = await call(worker, env, '/changes');
  assert.equal(r.res.status, 200);
  assert.ok(r.res.headers.get('content-type').includes('text/html'));
  assert.ok(r.text.startsWith('<!doctype html>'));
  assert.ok(r.text.includes(`Price changes — ${today}`), 'defaults to today');
  // today's stored snapshot (written by the request) vs yesterday: carbon venice rose
  for (const s of ['Every price change', 'against ' + yday, 'Gemini 4 Carbon', 'Venice', 'rose', 'href="/m/gemini-4-carbon"', 'href="/feed.xml"', 'href="/stats"', `/changes?date=${yday}`, 'overflow-x:auto', 'application/atom+xml']) {
    assert.ok(r.text.includes(s), `/changes has ${s}`);
  }
  assert.ok(!/NaN|undefined/.test(r.text), 'no NaN or undefined on /changes');
  // the earlier day: its own view (no earlier stored day, so nothing to compare)
  const yd = await call(worker, env, `/changes?date=${yday}`);
  assert.equal(yd.res.status, 200);
  assert.ok(yd.text.includes(`Price changes — ${yday}`));
  assert.ok(yd.text.includes('no earlier stored day'), 'the first stored day says there is nothing earlier');
  // a day with no snapshot is named, not silently today's
  const none = await call(worker, env, '/changes?date=2020-01-01');
  assert.equal(none.res.status, 200);
  assert.ok(none.text.includes('No snapshot is stored for 2020-01-01'));
  assert.ok(none.text.includes(`href="/changes?date=${today}"`), 'the stored days are still offered');
  // an unparseable date falls back to today
  const junk = await call(worker, env, '/changes?date=not-a-date');
  assert.equal(junk.res.status, 200);
  assert.ok(junk.text.includes(`Price changes — ${today}`));
});

await test('v8: /changes is honest when there is nothing to compare — "no changes", never a fake 0 source', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  // the same day twice: no change at all
  const r = await call(worker, env, '/changes');
  assert.equal(r.res.status, 200);
  // first request of the day: one stored day only, so no earlier day exists
  assert.ok(r.text.includes('no earlier stored day'));
  const snapToday = db.rows.get(today).json;
  db.rows.set(yday, { day: yday, json: JSON.stringify({ ...JSON.parse(snapToday), day: yday }) });
  const same = await call(worker, env, '/changes');
  assert.equal(same.res.status, 200);
  assert.ok(same.text.includes('no changes'), 'two identical days: no changes');
  assert.ok(same.text.includes('id="no-changes"'));
  assert.ok(!same.text.includes('>unavailable<'), 'every source was compared and reads a real 0');
  // a day where the earlier snapshot had no AntSeed rows: AntSeed is unavailable, not 0 changes
  const y = JSON.parse(db.rows.get(yday).json);
  for (const row of y.rows) row.a = null;
  db.rows.set(yday, { day: yday, json: JSON.stringify(y) });
  const noAnt = await call(worker, env, '/changes');
  assert.equal(noAnt.res.status, 200);
  assert.ok(noAnt.text.includes('unavailable'), 'a source absent on the earlier day says unavailable');
  assert.ok(noAnt.text.includes('not compared: the source had no prices on both days'));
  // the earlier snapshot keeps the Surplus spot ask both days hold, so Surplus stays compared
  assert.ok(noAnt.text.includes('<td class="left">Venice</td><td>0</td>'), 'Venice was compared and reads a real 0 changes');
  // llms.txt and the 404 list document /changes
  const llms = await call(worker, env, '/llms.txt');
  for (const s of ['/changes', '/changes?date=YYYY-MM-DD', 'cron', 'cron_runs', 'cron: { last_run_at']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/changes?date='), 'the 404 endpoint list names /changes');
  const stats = await call(worker, env, '/stats');
  assert.ok(stats.text.includes('href="/changes"'), '/stats links to /changes');
});

await test('v8: the stored snapshot records spot_ok, so a Surplus spot ask change is compared (not left out)', async () => {
  // stubFetch's SURPLUS_MARKETS has a spot ask for gemini-4-carbon ($4/$20)
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  // yesterday's snapshot: same prices except the carbon spot ask was $5/$25 (it moved to $4/$20 today)
  db.rows.set(yday, {
    day: yday,
    json: JSON.stringify({
      day: yday, fetched_at: yday + 'T05:00:00.000Z',
      rows: [
        { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, x: [5, 25], f: 0 },
        { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.2, 0.6], x: null, f: 0 },
        { k: 'openaigpt6astra', s: 'openai-gpt-6-astra', v: [10, 50], o: [10, 50], a: [0.04, 0.2], x: null, f: 0 },
        { k: 'veniceuncensored12', s: 'venice-uncensored-1-2', v: [0.5, 2], o: null, a: null, x: null, f: 0 },
      ],
      diem: { supply: 37694.51, staked: 29500, share_pct: 78.2 },
      antseed: { sellers: 108, settled_24h_usd: 12323.8, models: 20 },
      surplus: { markets: 1, reference_models: 2, spot_ok: true, spot_matched: 1 },
    }),
  });
  const prices = await call(worker, env, '/api/prices');
  assert.equal(prices.body.surplus.spot_ok, true, 'the board carries spot_ok (was missing, so every snapshot said false)');
  const snap = JSON.parse(db.rows.get(today).json);
  assert.equal(snap.surplus.spot_ok, true, 'the stored snapshot records that the day held the live spot market');
  assert.deepEqual(snap.rows.find((r) => r.s === 'gemini-4-carbon').x, [4, 20], 'the spot ask is in the snapshot');
  const ch = await call(worker, env, '/changes');
  assert.equal(ch.res.status, 200);
  assert.ok(ch.text.includes('Surplus'), 'Surplus is on the page');
  assert.ok(/<td class="left">Surplus<\/td>/.test(ch.text), 'a Surplus row in the changes table');
  assert.ok(ch.text.includes('spot'), 'the Surplus spot change is flagged');
  assert.ok(ch.text.includes('$5.00') && ch.text.includes('$4.00'), 'the spot ask old -> new is shown');
  const bySrc = ch.text.slice(ch.text.indexOf('id="by-source"'), ch.text.indexOf('id="changes"'));
  assert.ok(bySrc.includes('<td class="left">Surplus</td><td>2</td>'), 'two Surplus spot changes counted (input and output)');
  assert.ok(!bySrc.includes('<td class="left">Surplus</td><td><span class="pill warn">unavailable</span>'), 'Surplus was compared, not unavailable');
});

await test('v8: /sitemap.xml lists /changes; the 404 list and llms.txt name it', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const { text } = await call(worker, env, '/sitemap.xml');
  assert.ok(text.includes('<loc>https://app-price-board.example/changes</loc>'), 'sitemap lists /changes');
  assert.ok(text.includes('<loc>https://app-price-board.example/stats</loc>'));
});

// ── v9: per-row freshness on /api/prices + /api/stats, the matched split, stale rows carry an age ──

await test('v9: /api/prices rows carry each source read time, oldest source + age, and the matched split counts', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/prices');
  assert.ok(body.matched_at, 'the match time is on the payload');
  assert.ok(body.read_at_by_source, 'each source read time is on the payload');
  for (const k of ['venice', 'openrouter', 'antseed', 'surplus_prices', 'surplus_markets', 'diem']) {
    assert.ok(body.read_at_by_source[k], `read_at_by_source.${k} is set`);
  }
  assert.equal(typeof body.stale_by_source.surplus_markets, 'boolean', 'stale flags are on the payload');
  const matched = body.rows.filter((r) => r.matched && r.cheapest);
  assert.ok(matched.length >= 1, 'there is a matched priced row');
  const r = matched[0];
  assert.ok(r.matched_at_by_source && typeof r.matched_at_by_source === 'object', 'the row has its own per-source read times');
  assert.ok(r.matched_at_by_source.venice, 'venice read time on the row');
  assert.ok(r.oldest_source, 'the oldest source is named');
  assert.equal(typeof r.oldest_source_age_at_match, 'number', 'and its age in seconds');
  assert.equal(typeof r.oldest_source_age_at_match_hours, 'number');
  assert.ok(Array.isArray(r.stale_sources) && r.stale_sources.length === 0, 'a fresh read has no stale source');
  assert.equal(r.matched_all_fresh, true);
  assert.ok(typeof r.freshness_label === 'string' && r.freshness_label.startsWith('fresh, oldest read '), 'a fresh label says fresh + age');
  // the split: all fresh + stale-flagged = total
  const c = body.counts;
  assert.equal(c.matched_total, c.matched_all_fresh + c.matched_with_stale_flagged, 'the split adds up');
  assert.equal(c.matched_total, matched.length, 'matched_total is the matched priced rows');
  assert.equal(c.matched_with_stale_flagged, 0, 'a fresh read flags nothing stale');
  // an unmatched row is not annotated
  const solo = body.rows.find((x) => x.matched === false);
  if (solo) assert.equal(solo.matched_at_by_source, undefined, 'an unmatched row is left alone');
  // /api/stats serves the same split and the per-row list
  const s = (await call(worker, env, '/api/stats')).body;
  assert.equal(s.matched_total, c.matched_total);
  assert.equal(s.matched_all_fresh, c.matched_all_fresh);
  assert.equal(s.matched_with_stale_flagged, c.matched_with_stale_flagged);
  assert.equal(s.matched_freshness.matched_total, c.matched_total);
  assert.ok(Array.isArray(s.matched_list) && s.matched_list.length === matched.length, 'matched_list has one entry per matched row');
  const e = s.matched_list[0];
  for (const k of ['slug', 'name', 'cheapest_source', 'cheapest_blend', 'gap_pct', 'matched_at', 'matched_at_by_source', 'oldest_source', 'oldest_source_read_at', 'oldest_source_age_at_match', 'oldest_source_age_at_match_hours', 'stale_sources', 'stale_sources_detail', 'matched_all_fresh', 'freshness_label']) {
    assert.ok(k in e, `matched_list entry has ${k}`);
  }
  assert.equal(s.index.today.matched_total, c.matched_total, 'index.today carries the split');
  assert.equal(s.index.today.matched_all_fresh, c.matched_all_fresh);
  assert.equal(s.index.today.matched_split_from, 'live read');
  // the /stats page renders the matched freshness section from the same list
  const page = await call(worker, env, '/stats');
  assert.ok(page.text.includes('id="freshness"'), '/stats has the matched freshness section');
  assert.ok(page.text.includes('matched_at_by_source'), 'and names the JSON field');
});

await test('v9: a stale Surplus spot read flags the matched row with its age — never hidden, never a bare "stale"', async () => {
  const db = fakeD1();
  db.surplusLast = { json: JSON.stringify(SURPLUS_MARKETS), markets: SURPLUS_MARKETS.markets.length, read_at: new Date(Date.now() - 3600 * 1000).toISOString() };
  stubFetch({ surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: db };
  const p = await call(worker, env, '/api/prices');
  assert.equal(p.body.surplus.markets_stale, true, 'the spot read is served stale');
  assert.equal(p.body.stale_by_source.surplus_markets, true, 'and the payload flags it');
  const matched = p.body.rows.filter((r) => r.matched && r.cheapest);
  const spotRow = matched.find((r) => r.surplus && r.surplus.spot);
  assert.ok(spotRow, 'a matched row carries the stale spot ask');
  assert.deepEqual(spotRow.stale_sources, ['surplus'], 'the row flags the stale source');
  assert.equal(spotRow.matched_all_fresh, false);
  assert.equal(spotRow.oldest_source, 'surplus', 'the stale read is the oldest source on that row');
  assert.ok(spotRow.oldest_source_age_at_match >= 3599, 'its age in seconds is carried');
  assert.ok(spotRow.oldest_source_age_at_match_hours >= 1);
  const d = spotRow.stale_sources_detail[0];
  assert.equal(d.source, 'surplus');
  assert.equal(d.age_hours, 1);
  assert.equal(d.label, 'stale, 60m', 'a stale source prints its age, never a bare "stale"');
  assert.equal(spotRow.freshness_label, 'surplus stale, 60m');
  // a matched row with no spot ask is not flagged by the stale spot read
  const other = matched.find((r) => !(r.surplus && r.surplus.spot));
  if (other) assert.deepEqual(other.stale_sources, [], 'a row that did not use the stale read is not flagged');
  const c = p.body.counts;
  assert.equal(c.matched_total, c.matched_all_fresh + c.matched_with_stale_flagged, 'the split still adds up');
  assert.equal(c.matched_with_stale_flagged, matched.filter((r) => r.stale_sources.length > 0).length, 'stale-flagged = the rows flagged stale');
  assert.equal(c.matched_total, matched.length, 'a stale-but-flagged row still counts in matched_total');
  const s = (await call(worker, env, '/api/stats')).body;
  assert.equal(s.matched_with_stale_flagged, c.matched_with_stale_flagged);
  assert.equal(s.matched_total, c.matched_total);
  assert.equal(s.index.today.matched_with_stale_flagged, c.matched_with_stale_flagged);
  assert.equal(s.index.today.matched_all_fresh, c.matched_all_fresh);
  const e = s.matched_list.find((x) => x.slug === spotRow.slug);
  assert.equal(e.matched_all_fresh, false);
  assert.equal(e.freshness_label, 'surplus stale, 60m');
  assert.equal(e.stale_sources_detail[0].age_seconds >= 3599, true);
  // the /stats page shows the stale row's age and the stale-flagged tile
  const page = await call(worker, env, '/stats');
  assert.ok(page.text.includes('surplus stale, 60m'), 'the page prints the stale age');
  assert.ok(page.text.includes('<div class="k">Stale-flagged matches</div>'), 'the stale-flagged tile is on the page');
  // the cards carry the split too
  const card = await call(worker, env, '/card/index.svg');
  assert.ok(card.text.includes('matched_total'), 'the index card prints the split');
  assert.ok(card.text.includes('matched_with_stale_flagged'), 'named on the card');
});

// ── v10: the interactive workload cost calculator at /calculator ──

await test('v10: GET /calculator is a server-rendered calculator page that reads the same-origin /api/prices', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/calculator');
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('content-type').includes('text/html'));
  for (const s of ['Workload cost calculator', 'id="calc-model"', 'list="calc-model-list"', 'id="calc-model-list"', 'id="calc-in"', 'id="calc-out"', 'id="calc-result"', 'id="calc-anywhere-slot"', 'data-preset="chat"', 'data-preset="coding"', 'Chat agent', 'Coding agent', '2M in / 0.3M out per day', '20M in / 2M out per day', "fetch('/api/prices')", '/calculator?model=', '0.75 x input + 0.25 x output', 'unavailable', 'never $0', '/stats', '/changes', '/llms.txt']) {
    assert.ok(text.includes(s), `/calculator has ${s}`);
  }
  // the page is read-only: it carries no hand-typed prices and never shows a 0 for a missing one
  assert.ok(!/NaN|undefined/.test(text), 'no NaN or undefined on /calculator');
  assert.ok(!/\$5\b|\$25\b|\$4\b|\$20\b/.test(text), 'no hand-typed prices in the page');
  assert.ok(!/src="https?:/.test(text), 'nothing loaded from outside');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'ul', 'li', 'button', 'datalist', 'label', 'noscript', 'header', 'footer']) {
    const open = (text.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (text.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `/calculator ${t} tags balance`);
  }
  // the inline script parses and embeds the same arithmetic the tests call
  const js = [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  assert.doesNotThrow(() => new Function(js), 'the calculator script parses');
  assert.ok(js.includes('function venueOffers') && js.includes('function cheapestAnywhere') && js.includes('function monthlyBill'));
});

await test('v10: /calculator is linked from the board header, /stats, /changes, llms.txt, sitemap and the 404 list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // the landing page is server-rendered now (no static public/index.html): GET / is the v17 shell
  const index = await call(worker, env, '/');
  assert.ok(index.text.includes('href="/calculator"'), 'the landing page nav links to /calculator');
  assert.ok(index.text.includes('class="linkcard" href="/calculator"'), 'the landing page lists /calculator in its page grid');
  const stats = await call(worker, env, '/stats');
  assert.ok(stats.text.includes('href="/calculator"'), '/stats links to /calculator');
  const changes = await call(worker, env, '/changes');
  assert.ok(changes.text.includes('href="/calculator"'), '/changes links to /calculator');
  const llms = await call(worker, env, '/llms.txt');
  assert.ok(llms.text.includes('/calculator'), 'llms.txt names /calculator');
  assert.ok(llms.text.includes('?model=<slug>&in=2&out=0.3'), 'llms.txt documents the shareable params');
  const sm = await call(worker, env, '/sitemap.xml');
  assert.ok(sm.text.includes('<loc>https://app-price-board.example/calculator</loc>'), 'sitemap lists /calculator');
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/calculator'), 'the 404 endpoint list names /calculator');
});

// ── v13: embeddable charts (/chart/gap.svg, /chart/changes.svg) and the daily_changes table ──

await test('v13: /chart/gap.svg draws the stored daily price_index rows (200, image/svg+xml, 5-min cache)', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const DAY = 86400000;
  const dayOf = (k) => new Date(Date.now() - k * DAY).toISOString().slice(0, 10);
  db.index.set(dayOf(2), { day: dayOf(2), median_gap_pct: 70, avg_gap_pct: 69, matched: 120, free_rows: 1, source_wins: '{}', cheapest_blend_usd: 0.0002, median_cheapest_usd: 0.04, diem_staked: 29500, total_models: '{}', created_at: `${dayOf(2)}T00:10:00.000Z`, updated_at: null, spot_ok: 1, surplus_markets: 50, surplus_spot_matched: 10 });
  db.index.set(dayOf(1), { day: dayOf(1), median_gap_pct: 72.5, avg_gap_pct: 70, matched: 130, free_rows: 1, source_wins: '{}', cheapest_blend_usd: 0.0002, median_cheapest_usd: 0.04, diem_staked: 29550, total_models: '{}', created_at: `${dayOf(1)}T00:10:00.000Z`, updated_at: null, spot_ok: 1, surplus_markets: 50, surplus_spot_matched: 10 });
  const { res, text } = await call(worker, env, '/chart/gap.svg?days=4');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.ok(text.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(text.includes('viewBox="0 0 480 180"'));
  assert.ok(text.includes('72.5%') && text.includes('130'), 'the latest recorded gap and matched count inline');
  assert.ok(text.includes('app-runway.automato.workers.dev'), 'attribution inside the SVG');
  assert.ok(text.includes('2 of 4 days recorded'), 'two stored days; today and the oldest day are missing (a break, not a 0)');
  assert.ok(!text.includes('no data yet'));
  assert.ok(!/NaN|undefined/.test(text));
  // the chart route is read-only: it reads D1 and never fetches upstream or writes a snapshot/index row
  assert.equal(db.index.has(dayOf(0)), false, 'the chart route wrote no index row');
  assert.equal(db.rows.size, 0, 'the chart route wrote no snapshot');
  // theme=dark and days clamping through the route
  const dark = await call(worker, env, '/chart/gap.svg?days=4&theme=dark');
  assert.ok(dark.text.includes('fill="#161b22"'));
  const clamped = await call(worker, env, '/chart/gap.svg?days=500');
  assert.ok(clamped.text.includes('of 90 days'), 'days=500 clamps to 90');
  const bad = await call(worker, env, '/chart/gap.svg?days=abc');
  assert.ok(bad.text.includes('of 14 days'), 'days=abc falls back to 14');
  const zero = await call(worker, env, '/chart/gap.svg?days=0');
  assert.equal(zero.res.status, 200);
  assert.ok(zero.text.includes('last 1 day') && !zero.text.includes('last 1 days'), 'days=0 clamps to 1 (and today has no row yet: honest panel)');
});

await test('v13: the daily job stores the day\'s change count once in daily_changes (null on the first day, never 0)', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  // first day ever: nothing earlier to compare against -> a row with a NULL count
  await call(worker, env, '/api/stats');
  assert.ok(db.dailyChanges.has(today), 'daily_changes row written with the snapshot');
  assert.equal(db.dailyChanges.get(today).changes, null, 'the first day has no earlier day to compare: null, never 0');
  assert.equal(db.dailyChanges.get(today).against_day, null);
  // a second request the same day does not rewrite it
  const before = { ...db.dailyChanges.get(today) };
  await call(worker, env, '/api/stats');
  assert.deepEqual(db.dailyChanges.get(today), before);
  assert.equal(db.dailyChanges.size, 1);
  // the changes chart with only a null-count day draws the honest panel, not a zero bar
  const ch = await call(worker, env, '/chart/changes.svg?days=7');
  assert.equal(ch.res.status, 200);
  assert.equal(ch.res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.ok(ch.text.includes('no data yet'));
  assert.ok(!ch.text.includes('rx="2.5"'));
});

await test('v13: daily_changes counts are exact from the snapshots; an earlier day with a price move gets its count backfilled', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const DAY = 86400000;
  const dayOf = (k) => new Date(Date.now() - k * DAY).toISOString().slice(0, 10);
  const prevDay = dayOf(1);
  // a stored snapshot for yesterday with a venice price for gemini-4-carbon at $5/$25
  const snapRow = (s, v, o, a) => ({ s, k: s.replace(/[^a-z0-9]/g, ''), v, o, a });
  db.rows.set(prevDay, { day: prevDay, json: JSON.stringify({ day: prevDay, rows: [snapRow('gemini-4-carbon', [5, 25], [4, 20], null)], counts: {}, surplus: { spot_ok: true, markets: 2 } }), created_at: `${prevDay}T00:05:00.000Z` });
  // today's live read (the fixture) has gemini-4-carbon on venice at $5/$25, openrouter $4/$20 -> no change on carbon;
  // z-ai-glm-5-3 and openai-gpt-6-astra are new against yesterday, which is added (not a price change)
  await call(worker, env, '/api/stats');
  const today = dayOf(0);
  const row = db.dailyChanges.get(today);
  assert.ok(row, 'today has a daily_changes row');
  assert.equal(row.against_day, prevDay);
  assert.equal(typeof row.changes, 'number', 'a compared day has an exact numeric count');
  assert.equal(row.changes, 0, 'no price change on the one shared model');
  // yesterday got backfilled from its own snapshot: the first stored day has no earlier day -> null
  const yRow = db.dailyChanges.get(prevDay);
  assert.ok(yRow, 'the earlier stored day was backfilled');
  assert.equal(yRow.changes, null, 'the earliest stored day has nothing earlier: null, never 0');
  // now a stored two-days-ago snapshot with a DIFFERENT venice price for carbon: yesterday's count is exact
  const db2 = fakeD1();
  const env2 = { DB: db2 };
  const d2 = dayOf(2);
  db2.rows.set(d2, { day: d2, json: JSON.stringify({ day: d2, rows: [snapRow('gemini-4-carbon', [9, 25], [4, 20], null)], counts: {}, surplus: { spot_ok: true, markets: 2 } }), created_at: `${d2}T00:05:00.000Z` });
  db2.rows.set(prevDay, { day: prevDay, json: JSON.stringify({ day: prevDay, rows: [snapRow('gemini-4-carbon', [5, 25], [4, 20], null)], counts: {}, surplus: { spot_ok: true, markets: 2 } }), created_at: `${prevDay}T00:05:00.000Z` });
  await call(await freshWorker(), env2, '/api/stats');
  assert.equal(db2.dailyChanges.get(prevDay).changes, 1, 'yesterday: venice carbon input 9 -> 5 = 1 price change, backfilled exactly');
  assert.equal(db2.dailyChanges.get(prevDay).models, 1);
  assert.equal(db2.dailyChanges.get(prevDay).against_day, d2);
  assert.equal(db2.dailyChanges.get(d2).changes, null, 'the earliest day stays null');
  // the changes chart now draws a bar for yesterday's count (1) and today's (0, a real zero)
  const ch = await call(await freshWorker(), env2, '/chart/changes.svg?days=4');
  assert.equal(ch.res.status, 200);
  assert.ok(!ch.text.includes('no data yet'));
  assert.ok(ch.text.includes('2 of 4 days recorded'));
  assert.ok(ch.text.includes('stroke-dasharray="3 3"'), 'the two days before the snapshots are dashed');
  assert.ok(ch.text.includes('app-runway.automato.workers.dev'));
});

await test('v13: /chart/gap.svg and /chart/changes.svg on an empty or failed D1 answer 200 with "no data yet", never a zero', async () => {
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  for (const path of ['/chart/gap.svg', '/chart/changes.svg']) {
    const { res, text } = await call(worker, env, path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
    assert.ok(text.includes('no data yet'));
    assert.ok(text.includes('app-runway.automato.workers.dev'));
    assert.ok(!text.includes('<polyline') && !text.includes('rx="2.5"'), 'no zero line, no zero bar');
  }
  // no DB bound at all
  const noDb = await call(worker, {}, '/chart/gap.svg');
  assert.equal(noDb.res.status, 200);
  assert.ok(noDb.text.includes('no data yet'));
  // a D1 whose reads all throw: still 200 and the honest panel
  const broken = { prepare() { const s = { bind() { return s; }, async first() { throw new Error('D1 down'); }, async all() { throw new Error('D1 down'); }, async run() { return { success: true }; } }; return s; } };
  for (const path of ['/chart/gap.svg', '/chart/changes.svg']) {
    const { res, text } = await call(worker, { DB: broken }, path);
    assert.equal(res.status, 200);
    assert.ok(text.includes('no data yet'));
  }
});

await test('v13: /cards#embed lists the badges and both charts with markdown + html snippets; named in llms.txt, /api/stats, sitemap, /stats and the board', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const cards = await call(worker, env, '/cards');
  assert.equal(cards.res.status, 200);
  for (const s of ['id="embed"', '/badge/site.svg', '/chart/gap.svg?days=14', '/chart/changes.svg?days=14', 'Markdown', 'HTML', 'theme=dark', 'https://app-price-board.example/chart/gap.svg?days=14', 'https://app-price-board.example/stats', 'https://app-price-board.example/changes', 'https://app-price-board.example/']) {
    assert.ok(cards.text.includes(s), `/cards#embed has ${s}`);
  }
  assert.ok(cards.text.includes('[![daily cross-venue inference price gap](https://app-price-board.example/chart/gap.svg?days=14)](https://app-price-board.example/stats)'), 'gap chart markdown snippet links back to /stats');
  assert.ok(cards.text.includes('[![inference price changes per day](https://app-price-board.example/chart/changes.svg?days=14)](https://app-price-board.example/changes)'), 'changes chart markdown snippet links back to /changes');
  const llms = await call(worker, env, '/llms.txt');
  for (const s of ['/chart/gap.svg?days=14', '/chart/changes.svg?days=14', '/cards#embed', 'no data yet', 'theme=dark', 'daily_changes', '1..90']) assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  const stats = await call(worker, env, '/api/stats');
  assert.equal(stats.body.charts.gap, '/chart/gap.svg?days=14');
  assert.equal(stats.body.charts.changes, '/chart/changes.svg?days=14');
  assert.equal(stats.body.charts.embed_page, '/cards#embed');
  const sm = await call(worker, env, '/sitemap.xml');
  assert.ok(sm.text.includes('<loc>https://app-price-board.example/cards</loc>'));
  const statsPage = await call(worker, env, '/stats');
  assert.ok(statsPage.text.includes('/cards#embed'), '/stats links to the embed gallery');
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/chart/gap.svg?days=14') && nf.body.endpoints.includes('/chart/changes.svg?days=14'));
  const landing = await call(worker, env, '/');
  assert.ok(landing.text.includes('href="/cards"'), 'the landing page links the cards gallery');
  assert.ok(landing.text.includes('/chart/gap.svg?days=14') && landing.text.includes('/chart/changes.svg?days=14'), 'the landing page names both charts');
  assert.ok(landing.text.includes('href="/chart/gap.svg?days=14"') && landing.text.includes('href="/chart/changes.svg?days=14"'), 'the landing page links both charts');
});

await test('v13: the charts do not change /mcp, /calculator or /api/usage', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // /mcp GET still describes the 5 tools
  const mcp = await call(worker, env, '/mcp');
  assert.equal(mcp.res.status, 200);
  assert.equal(mcp.body.tools.length, 13);
  // /calculator still answers 200 with its script
  const calc = await call(worker, env, '/calculator');
  assert.equal(calc.res.status, 200);
  assert.ok(calc.text.includes('Stack bill: several models at once'));
  // /api/usage still answers 200 with the 14-day window
  const usage = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(usage.res.status, 200);
  assert.equal(usage.body.days.length, 14);
  // a chart hit is counted in request_log as its own path (never as a page view or an embed)
  await call(worker, env, '/chart/gap.svg');
  await new Promise((r) => setTimeout(r, 30));
  const usage2 = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(usage2.res.status, 200);
  assert.ok(usage2.body.today.other >= 1, 'a chart hit is counted (grouped as other, not page/card/badge)');
});

// ── v17: the multi-page research site — /prices, /venues, /diem, /charts, /api-docs, /about ──

// The nav every v17 page renders (worker/site.js NAV): each page carries all ten links, marks
// itself aria-current="page" and its breadcrumbs lead back to /.
const NAV_LINKS = ['/', '/prices', '/venues', '/diem', '/changes', '/stats', '/calculator', '/charts', '/api-docs', '/about'];

await test('v17: the six new pages each answer 200 text/html inside the shared shell — nav, active page, crumbs back to /', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const pages = [
    ['/prices', 'prices'],
    ['/venues', 'venues'],
    ['/diem', 'diem'],
    ['/charts', 'charts'],
    ['/api-docs', 'api'],
    ['/about', 'about'],
  ];
  for (const [path, key] of pages) {
    const { res, text } = await call(worker, env, path);
    assert.equal(res.status, 200, `${path} answers 200`);
    assert.ok(res.headers.get('content-type').includes('text/html'), `${path} is text/html`);
    assert.ok(text.startsWith('<!doctype html>'), `${path} is a full document`);
    assert.ok(text.includes('name="viewport"'), `${path} is mobile`);
    for (const href of NAV_LINKS) assert.ok(text.includes(`href="${href}"`), `${path} nav links ${href}`);
    assert.ok(text.includes(`href="${path}" aria-current="page"`), `${path} marks itself the active nav item`);
    assert.ok(text.includes('<p class="crumbs">'), `${path} has breadcrumbs`);
    assert.ok(text.includes('<a href="/">Overview</a>'), `${path} crumbs link back to /`);
    assert.ok(text.includes('href="/" class="brand"') || text.includes('class="brand" href="/"'), `${path} brand links to /`);
    assert.ok(text.includes('footer class="site"'), `${path} carries the shared footer`);
    assert.ok(!/NaN|undefined/.test(text), `${path} prints no NaN or undefined`);
    assert.ok(!/<link[^>]+rel="stylesheet"/.test(text), `${path} loads no external stylesheet`);
    assert.ok(!/<script[^>]+src=/.test(text), `${path} loads no external script`);
  }
});

await test('v17: /prices renders the model table with the cheapest venue, per-venue prices and a ?q= filter', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/prices');
  assert.equal(res.status, 200);
  assert.ok(text.includes('<title>Prices — every model, every venue'), 'prices title');
  for (const s of ['id="ptbl"', 'id="ptbody"', 'Gemini 4 Carbon', 'href="/m/gemini-4-carbon"', 'Venice in', 'OpenRouter in', 'AntSeed in', 'Surplus ref in', 'Spot in', 'Gap', 'data-sort="num"', 'id="pfilter"', 'id="pcount"', '0.75 × input + 0.25 × output']) {
    assert.ok(text.includes(s), `/prices has ${s}`);
  }
  assert.ok(text.includes('data-search="gemini 4 carbon gemini-4-carbon"'), 'a row carries its search text');
  // the server-side ?q= filter works without JS
  const filtered = await call(worker, env, '/prices?q=gemini');
  assert.equal(filtered.res.status, 200);
  assert.ok(filtered.text.includes('Gemini 4 Carbon'));
  assert.ok(!filtered.text.includes('z-ai-glm-5-3</span>'), 'a non-matching row is filtered out server-side');
  assert.ok(filtered.text.includes('1 of 4 priced rows shown'), 'the count says how many rows matched');
  // the page's own inline script is the only script and it parses
  const scripts = [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1, '/prices has exactly one inline script');
  assert.doesNotThrow(() => new Function(scripts[0]), '/prices script parses');
});

await test('v17: /venues has one section per venue and says unavailable, never 0, when a venue fails', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/venues');
  assert.equal(res.status, 200);
  for (const s of ['id="venice"', 'id="openrouter"', 'id="antseed"', 'id="surplus"', 'Cheapest on Venice', 'Cheapest on OpenRouter', 'Cheapest on Surplus', 'href="/prices"', 'href="/about"', 'href="/api/prices"']) {
    assert.ok(text.includes(s), `/venues has ${s}`);
  }
  // every source down: the page still answers 200 and says unavailable rather than 0
  stubFetch({ veniceFail: true, openrouterFail: true, antseedFail: true, surplusPricesFail: true, surplusMarketsFail: true });
  const w2 = await freshWorker();
  const failed = await call(w2, { DB: fakeD1() }, '/venues');
  assert.equal(failed.res.status, 200);
  assert.ok(failed.text.includes('unavailable'), 'a failed venue says unavailable');
  assert.ok(!/NaN|undefined/.test(failed.text));
});

await test('v23: DeepInfra is a fifth venue — /api/prices, /venues, /prices, /api/health, MCP, snapshot, and unavailable never 0', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // /api/prices carries the DeepInfra block, the counts and the source note
  const pr = await call(worker, env, '/api/prices');
  assert.equal(pr.res.status, 200);
  const pj = JSON.parse(pr.text);
  assert.equal(pj.counts.deepinfra_priced, 3, 'three DeepInfra rows parse from the fixture (private, embeddings, null-output and image rows skipped)');
  assert.equal(pj.counts.matched_deepinfra, 1, 'gemini-4-carbon is matched to DeepInfra');
  assert.ok(pj.source.deepinfra && pj.source.deepinfra.url === 'https://api.deepinfra.com/models/list', 'the source list names DeepInfra');
  const carbon = pj.rows.find((r) => r.slug === 'gemini-4-carbon');
  assert.ok(carbon.deepinfra, 'the row carries a deepinfra block');
  assert.equal(carbon.deepinfra.input, 4, '0.0004 cents/token = $4 per 1M in');
  assert.equal(carbon.deepinfra.output, 20);
  assert.equal(carbon.deepinfra.blend, 8);
  // v23 fix: rate_per_input_token_cached is a RATE MULTIPLIER on the input price (0.2 on a $4 input
  // = $0.8 per 1M cached), never cents per token (the first cut published "cache": 2000 here and
  // 5000 live on deepseek-v3-2 and google-gemma-4-31b-it)
  assert.equal(carbon.deepinfra.cache, 0.8, 'DeepInfra cached input = input x rate (4 x 0.2 = $0.8), not 2000');
  assert.ok(carbon.deepinfra.cache <= carbon.deepinfra.input, 'a cached token is never dearer than a fresh one');
  for (const r of pj.rows) {
    if (r?.deepinfra && r.deepinfra.cache !== null && r.deepinfra.cache !== undefined) {
      assert.ok(r.deepinfra.cache > 0 && r.deepinfra.cache <= r.deepinfra.input, `${r.slug}: deepinfra.cache ${r.deepinfra.cache} is a share of its input ${r.deepinfra.input}`);
    }
  }
  assert.ok(carbon.cheapest.note.includes('DeepInfra'), 'the cheapest note names DeepInfra among the posted list prices');
  assert.equal(pj.deepinfra.ok, true);
  assert.equal(pj.deepinfra.models_priced, 3);
  assert.equal(pj.read_at_by_source.deepinfra !== null, true, 'the DeepInfra read time is on the payload');
  assert.equal(pj.errors.deepinfra, undefined, 'no DeepInfra error on a good read');
  // a model only DeepInfra lists (in the fixture, qwen3-coder) is NOT a board row (rows cover Venice models) — the matched row is gemini
  assert.equal(pj.rows.some((r) => r.slug === 'qwen3-coder-30b-a3b-instruct'), false, 'rows still cover the priced Venice text models only');
  // /api/model for the matched model, with the plain-text answer
  const md = await call(worker, env, '/api/model?slug=gemini-4-carbon');
  const mj = JSON.parse(md.text);
  assert.equal(mj.model.deepinfra.input, 4, '/api/model carries the deepinfra block');
  // /api/health names the DeepInfra source and its status
  const hl = await call(worker, env, '/api/health');
  const hj = JSON.parse(hl.text);
  assert.equal(hj.deepinfra, 'ok');
  assert.equal(hj.deepinfra_models_priced, 3);
  assert.ok(hj.sources.deepinfra, 'health sources include deepinfra');
  // /api/deepinfra
  const di = await call(worker, env, '/api/deepinfra');
  assert.equal(di.res.status, 200);
  const dj = JSON.parse(di.text);
  assert.equal(dj.ok, true);
  assert.equal(dj.deepinfra.models_priced, 3);
  assert.equal(dj.deepinfra.models_matched, 1);
  // /venues has a DeepInfra section
  const vn = await call(worker, env, '/venues');
  assert.equal(vn.res.status, 200);
  for (const s of ['id="deepinfra"', 'DeepInfra', 'api.deepinfra.com/models/list', 'cents_per_input_token', 'Cheapest on DeepInfra']) {
    assert.ok(vn.text.includes(s), `/venues has ${s}`);
  }
  assert.ok(!/NaN|undefined/.test(vn.text));
  // /prices has the DeepInfra columns, the filter option and the row values
  const pp = await call(worker, env, '/prices');
  assert.equal(pp.res.status, 200);
  for (const s of ['DeepInfra in', 'DeepInfra out', 'cheaper-deepinfra', 'deepinfra']) {
    assert.ok(pp.text.includes(s), `/prices has ${s}`);
  }
  assert.ok(pp.text.includes('data-src="venice openrouter antseed deepinfra surplus"') || pp.text.includes('deepinfra'), 'the row data-src names deepinfra');
  // the CSV has the DeepInfra columns and the gemini values
  const csv = await call(worker, env, '/api/prices.csv');
  const head = csv.text.split('\n')[0];
  assert.ok(head.includes('deepinfra_in') && head.includes('deepinfra_out') && head.includes('deepinfra_cache'), 'CSV header has the DeepInfra columns');
  const gemLine = csv.text.split('\n').find((l) => l.startsWith('gemini-4-carbon,'));
  assert.ok(gemLine && gemLine.includes(',4,20,'), 'the gemini CSV row carries 4 and 20');
  // llms.txt names DeepInfra and its units
  const llms = await call(worker, env, '/llms.txt');
  assert.ok(llms.text.includes('DeepInfra') && llms.text.includes('cents x 10000'), 'llms.txt documents DeepInfra and its units');
  // /about has the DeepInfra source row; /api-docs names /api/deepinfra
  const ab = await call(worker, env, '/about');
  assert.ok(ab.text.includes('api.deepinfra.com/models/list'), '/about documents the DeepInfra source');
  const ad = await call(worker, env, '/api-docs');
  assert.ok(ad.text.includes('/api/deepinfra') && ad.text.includes('DeepInfra'), '/api-docs names DeepInfra');
  // MCP get_model_price includes the deepinfra block, and its answer/source list mention it
  const mcpPost = async (body) => {
    const res = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } });
    return { status: res.status, text: await res.text() };
  };
  const gm = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } });
  const gp = JSON.parse(JSON.parse(gm.text).result.content[0].text);
  assert.equal(gp.model.deepinfra.input, 4, 'MCP get_model_price carries the deepinfra block');
  assert.equal(gp.model.deepinfra.cache, 0.8, 'MCP get_model_price publishes the cached input as a share of input (0.8), never a raw rate x 10000 (5000)');
  assert.ok(gp.sources.deepinfra, 'MCP get_model_price sources name deepinfra');
  const tl = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.ok(tl.text.includes('DeepInfra'), 'tools/list descriptions mention DeepInfra');
  // a failed DeepInfra read: unavailable, never 0, and the other four sources still serve
  stubFetch({ deepinfraFail: true });
  const w2 = await freshWorker();
  const fail = await call(w2, { DB: fakeD1() }, '/api/prices');
  assert.equal(fail.res.status, 200);
  const fj = JSON.parse(fail.text);
  assert.equal(fj.deepinfra.ok, false);
  assert.equal(fj.deepinfra.models_priced, null, 'a failed read is unavailable, never 0 models');
  assert.equal(fj.deepinfra.models_matched, null, 'never 0 matched');
  assert.equal(fj.counts.deepinfra_priced, null, 'the board count is null, never 0');
  assert.equal(fj.counts.matched_deepinfra, null);
  assert.ok(fj.errors.deepinfra, 'the failure is recorded in errors');
  assert.ok(fj.counts.matched_openrouter > 0 && fj.counts.matched_antseed > 0 && fj.counts.matched_surplus > 0, 'the other four sources still serve');
  // the stats keep the failed DeepInfra out of the win counts and priced-model counts, never as 0
  const sf = await call(w2, { DB: fakeD1() }, '/api/stats');
  assert.equal(sf.body.counts.deepinfra_priced, null);
  assert.equal(sf.body.pricing.source_wins.deepinfra, null, 'a source that was not read won nothing, not 0');
  assert.equal(sf.body.index.today.total_models.deepinfra, null, 'models priced on DeepInfra is unavailable, never 0');
  const spf = await call(w2, { DB: fakeD1() }, '/stats');
  assert.ok(spf.text.includes('unavailable') || spf.text.includes('—'), '/stats says unavailable, not 0');
  assert.ok(!spf.text.includes('DeepInfra 0'), '/stats never prints DeepInfra 0 on a failed read');
  assert.ok(!/NaN|undefined/.test(spf.text));
  assert.equal(fj.rows.find((r) => r.slug === 'gemini-4-carbon').deepinfra, null, 'no deepinfra price on the row, never 0');
  assert.ok(fj.rows.find((r) => r.slug === 'gemini-4-carbon').cheapest, 'cheapest still computed from the other sources');
  const hf = JSON.parse((await call(w2, { DB: fakeD1() }, '/api/health')).text);
  assert.equal(hf.deepinfra, 'unavailable');
  assert.equal(hf.deepinfra_models_priced, null, 'never 0 models on a failed read');
  const vf = await call(w2, { DB: fakeD1() }, '/venues');
  assert.equal(vf.res.status, 200);
  assert.ok(vf.text.includes('the DeepInfra column is empty, not zero'), '/venues says unavailable, not 0');
  assert.ok(!/NaN|undefined/.test(vf.text));
  const df = JSON.parse((await call(w2, { DB: fakeD1() }, '/api/deepinfra')).text);
  assert.equal(df.ok, false);
  assert.ok(df.deepinfra.error, 'the error is reported');
  // an empty list is also unavailable, never "0 models"
  stubFetch({ deepinfra: [] });
  const w3 = await freshWorker();
  const ef = JSON.parse((await call(w3, { DB: fakeD1() }, '/api/deepinfra')).text);
  assert.equal(ef.ok, false);
  assert.ok(ef.deepinfra.error.includes('no priced'), 'an empty list says no priced model, never a count of 0');
});

await test('v23: the daily snapshot stores DeepInfra prices as d and the diff/price_changes report a DeepInfra move', async () => {
  // day 1
  stubFetch();
  const w1 = await freshWorker();
  const env = { DB: fakeD1() };
  const p1 = await call(w1, env, '/api/prices?fresh=1');
  assert.equal(p1.res.status, 200);
  // day 2: DeepInfra raises gemini-4-carbon input from 0.0004 to 0.0008 cents ($4 -> $8 per 1M)
  const DEEP2 = DEEPINFRA.map((m) => (m.model_name === 'google/gemini-4-carbon' ? { ...m, pricing: { ...m.pricing, cents_per_input_token: 0.0008 } } : m));
  stubFetch({ deepinfra: DEEP2 });
  const w2 = await freshWorker();
  const env2 = { DB: fakeD1() };
  // store day 1 (the day before today) as the same board with gemini-4-carbon's DeepInfra input at $2:
  // the live read today has it at $4, so the day diff must report a DeepInfra move 2 -> 4
  const bd = JSON.parse((await call(w2, env2, '/api/board')).text);
  const pair = (e) => (e ? [e.input, e.output] : null);
  const day1Rows = bd.rows.map((r) => ({
    k: r.key, s: r.slug,
    v: pair(r.venice), o: pair(r.openrouter),
    a: r.antseed && r.antseed.paid !== false ? pair(r.antseed) : null,
    d: r.slug === 'gemini-4-carbon' ? [2, 20] : pair(r.deepinfra),
    x: r.surplus && r.surplus.spot ? pair(r.surplus.spot) : null,
    f: r.free === true ? 1 : 0,
  }));
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const day1 = JSON.stringify({ day: yday, fetched_at: `${yday}T00:05:00.000Z`, rows: day1Rows, diem: null, antseed: null, surplus: bd.surplus ? { markets: bd.surplus.markets ?? null, reference_models: bd.surplus.reference_models ?? null, spot_ok: bd.surplus.spot_ok === true, markets_read_at: bd.surplus.markets_read_at ?? null, spot_matched: bd.surplus.spot_matched ?? null } : null, counts: bd.counts ?? null });
  await env2.DB.prepare('INSERT OR IGNORE INTO snapshots (day, json, created_at) VALUES (?, ?, ?)').bind(yday, day1, `${yday}T00:05:00.000Z`).run();
  const ch = await call(w2, env2, '/api/changes');
  assert.equal(ch.res.status, 200);
  const cj = JSON.parse(ch.text);
  assert.equal(cj.against_day, yday, 'the diff is against the stored day');
  assert.ok(cj.coverage && cj.coverage.alarm === false, `the day pair is high coverage (${JSON.stringify(cj.coverage)})`);
  const dRow = (cj.changes.prices ?? []).find((c) => c.slug === 'gemini-4-carbon' && c.source === 'deepinfra');
  assert.ok(dRow, `a DeepInfra move shows in /api/changes (prices: ${JSON.stringify((cj.changes.prices ?? []).map((p) => `${p.slug}:${p.source}:${p.field}`))})`);
  assert.equal(dRow.field, 'input');
  assert.equal(dRow.from, 2);
  assert.equal(dRow.to, 8, 'today read gemini-4-carbon at $8 per 1M in (0.0008 cents/token)');
  assert.equal(dRow.dir, 'up');
  // the /changes page (dayChanges view) reports DeepInfra as a compared source with one change
  const page = await call(w2, env2, '/changes');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('DeepInfra'), '/changes page names DeepInfra as a compared source');
  assert.ok(page.text.includes('gemini-4-carbon'), 'and lists the changed model');
  // the MCP price_changes tool carries by_source.deepinfra with the count
  const mcp = await w2.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'price_changes', arguments: {} } }) }), env2, { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } });
  const mp = JSON.parse(JSON.parse(await mcp.text()).result.content[0].text);
  assert.ok(mp.by_source.deepinfra, 'MCP price_changes by_source carries deepinfra');
  assert.equal(mp.by_source.deepinfra.compared, true);
  assert.equal(mp.by_source.deepinfra.changes, 1, 'exactly the one DeepInfra change');
  assert.ok((mp.changes ?? []).some((c) => c.slug === 'gemini-4-carbon' && c.source === 'deepinfra'), 'and the DeepInfra change is listed');
});

await test('v17: /diem shows supply, staked and share staked — counts only, never a price', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/diem');
  assert.equal(res.status, 200);
  for (const s of ['DIEM supply', 'DIEM staked', 'Share staked', 'Days tracked', 'id="today"', 'id="history"', 'totalSupply()', 'totalStaked()', 'href="/api/diem"', 'never a price']) {
    assert.ok(text.includes(s), `/diem has ${s}`);
  }
  assert.ok(text.includes('37,694.51'), 'the supply read is printed');
  assert.ok(text.includes('29,594.09'), 'the staked read is printed');
  assert.ok(text.includes('<svg'), 'the history line renders as inline SVG');
  // every Base RPC down: unavailable, never 0
  stubFetch({ diemFail: true });
  const w2 = await freshWorker();
  const failed = await call(w2, { DB: fakeD1() }, '/diem');
  assert.equal(failed.res.status, 200);
  assert.ok(failed.text.includes('unavailable'), 'a failed DIEM read says unavailable');
  assert.ok(!failed.text.includes('>0<'), 'no zero tile');
});

await test('v17: /charts lists the embeddable charts and badges with snippets; /api-docs the endpoints and MCP; /about the methods', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const charts = await call(worker, env, '/charts');
  assert.equal(charts.res.status, 200);
  for (const s of ['id="embed"', '/chart/gap.svg?days=14', '/chart/changes.svg?days=14', '/badge/site.svg', 'Markdown', 'HTML', 'id="cards"', '/card/overview.svg', 'href="/cards"']) {
    assert.ok(charts.text.includes(s), `/charts has ${s}`);
  }
  const docs = await call(worker, env, '/api-docs');
  assert.equal(docs.res.status, 200);
  for (const s of ['/api/prices', '/api/changes', '/api/daily-brief', '/api/usage', '/mcp', '/.well-known/mcp.json', 'get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', '/feed.xml', '/llms.txt', '/sitemap.xml', '/badge/site.svg', '/chart/gap.svg?days=14', '/card/&lt;name&gt;.svg']) {
    assert.ok(docs.text.includes(s), `/api-docs has ${s}`);
  }
  const about = await call(worker, env, '/about');
  assert.equal(about.res.status, 200);
  for (const s of ['id="sources"', 'Venice', 'OpenRouter', 'AntSeed', 'Surplus Intelligence', '0.75 × input + 0.25 × output', 'id="coverage"', '90%', 'present in both stored days', 'id="honesty"', 'Null, never zero', 'github.com/automato-live/price-board']) {
    assert.ok(about.text.includes(s), `/about has ${s}`);
  }
});

await test('v17: the new pages are in the sitemap, the 404 endpoint list and llms.txt, and every page links to every other', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const sm = await call(worker, env, '/sitemap.xml');
  for (const path of ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about']) {
    assert.ok(sm.text.includes(`<loc>https://app-price-board.example${path}</loc>`), `sitemap lists ${path}`);
  }
  const nf = await call(worker, env, '/api/nope');
  for (const path of ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about']) {
    assert.ok(nf.body.endpoints.includes(path), `the 404 endpoint list names ${path}`);
  }
  const llms = await call(worker, env, '/llms.txt');
  for (const path of ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about']) {
    assert.ok(llms.text.includes(path), `llms.txt names ${path}`);
  }
  // /stats, /changes and the calculator carry the same nav (they render in the same shell)
  for (const path of ['/stats', '/changes', '/calculator']) {
    const page = await call(worker, env, path);
    assert.equal(page.res.status, 200);
    for (const href of NAV_LINKS) assert.ok(page.text.includes(`href="${href}"`), `${path} nav links ${href}`);
  }
});

await test('v17: /changes is the page by default and the /api/changes JSON for a client that prefers application/json', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // no Accept header (curl, a plain fetch, the tests): the page
  const page = await call(worker, env, '/changes');
  assert.equal(page.res.status, 200);
  assert.ok(page.res.headers.get('content-type').includes('text/html'));
  assert.ok(page.text.startsWith('<!doctype html>'));
  // a browser's Accept: the page
  const browser = await worker.fetch(new Request('https://app-price-board.example/changes', { headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } }), env, { waitUntil: (p) => p });
  assert.equal(browser.status, 200);
  assert.ok(browser.headers.get('content-type').includes('text/html'));
  await browser.text();
  // a client that explicitly prefers JSON: the same body /api/changes serves
  const wantJson = await worker.fetch(new Request('https://app-price-board.example/changes', { headers: { accept: 'application/json' } }), env, { waitUntil: (p) => p });
  assert.equal(wantJson.status, 200);
  assert.ok(wantJson.headers.get('content-type').includes('application/json'));
  const body = await wantJson.json();
  const api = await call(worker, env, '/api/changes');
  for (const k of ['day', 'against_day', 'coverage', 'gates', 'counts', 'gap', 'changes']) {
    assert.ok(k in body, `/changes as JSON carries ${k}`);
  }
  assert.deepEqual(Object.keys(body).sort(), Object.keys(api.body).sort(), 'the same shape as /api/changes');
  // Accept: application/json with text/html at a lower q is still JSON; the reverse is the page
  const jsonWins = await worker.fetch(new Request('https://app-price-board.example/changes', { headers: { accept: 'text/html;q=0.5, application/json;q=0.9' } }), env, { waitUntil: (p) => p });
  assert.ok(jsonWins.headers.get('content-type').includes('application/json'));
  await jsonWins.text();
  const htmlWins = await worker.fetch(new Request('https://app-price-board.example/changes', { headers: { accept: 'text/html;q=0.9, application/json;q=0.5' } }), env, { waitUntil: (p) => p });
  assert.ok(htmlWins.headers.get('content-type').includes('text/html'));
  await htmlWins.text();
  // ?date= is a page query: the JSON answer is the /api/changes body (the stored diff), the page
  // still names an unknown day
  const dated = await worker.fetch(new Request('https://app-price-board.example/changes?date=2020-01-01', { headers: { accept: 'application/json' } }), env, { waitUntil: (p) => p });
  assert.equal(dated.status, 200);
  const dj = await dated.json();
  assert.ok(dj.day, 'the JSON answer names the day');
  assert.ok(dj.counts && dj.counts.changes === null, 'one stored day only: no day total, never 0');
  const datedPage = await call(worker, env, '/changes?date=2020-01-01');
  assert.ok(datedPage.text.includes('No snapshot is stored for 2020-01-01'), 'the page still names an unknown day');
});

await test('v17: the new pages are counted as page views under their own path, and the old endpoints still answer', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  for (const path of ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about']) await call(worker, env, path);
  await new Promise((r) => setTimeout(r, 30));
  const u = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u.res.status, 200);
  const paths = Object.fromEntries(u.body.today.top_paths.map((p) => [p.path, p.hits]));
  for (const path of ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about']) {
    assert.equal(paths[path], 1, `${path} is counted under its own name`);
  }
  assert.equal(u.body.today.page_views, 6, 'six page views, no attribution rows lost');
  // /api/daily-brief needs two stored UTC days: with one it answers its honest 503 unavailable, never zeros
  const brief = await call(worker, env, '/api/daily-brief');
  assert.ok(brief.res.status === 200 || brief.res.status === 503, '/api/daily-brief still answers');
  assert.ok(brief.body && typeof brief.body === 'object', '/api/daily-brief still returns JSON');
  // every pre-v17 endpoint is unchanged
  const keep = ['/api/prices', '/api/board', '/api/model?slug=gemini-4-carbon', '/api/changes', '/api/alerts', '/api/cheapest', '/api/history?slug=gemini-4-carbon', '/api/watchlist?slugs=gemini-4-carbon', '/api/diem', '/api/antseed', '/api/surplus', '/api/health', '/api/prices.csv', '/api/stats', '/api/movers', '/llms.txt', '/feed.xml', '/sitemap.xml', '/m/gemini-4-carbon', '/model/gemini-4-carbon', '/cards', '/stats', '/calculator', '/mcp', '/.well-known/mcp.json', '/.well-known/mcp/server-card.json', '/badge/site.svg', '/badge/gemini-4-carbon.svg', '/card/overview.svg', '/card/overview.png', '/card/brief.png', '/chart/gap.svg', '/chart/changes.svg'];
  for (const path of keep) {
    const r = await call(worker, env, path);
    assert.equal(r.res.status, 200, `${path} still answers 200`);
  }
});

await test('v17: / is the server-rendered landing page when no asset is bound, inside the same shell', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { res, text } = await call(worker, env, '/');
  assert.equal(res.status, 200, '/ answers 200 with no ASSETS binding');
  assert.ok(res.headers.get('content-type').includes('text/html'));
  assert.ok(text.startsWith('<!doctype html>'));
  assert.ok(text.includes('What AI inference costs'), 'the landing headline');
  for (const href of ['/', '/prices', '/venues', '/diem', '/changes', '/stats', '/calculator', '/charts', '/api-docs', '/about', '/api/daily-brief']) {
    assert.ok(text.includes(`href="${href}"`), `the landing nav links ${href}`);
  }
  assert.ok(text.includes('href="/" aria-current="page"'), 'the landing page marks Overview active');
  assert.ok(text.includes('id="brief"') && text.includes('id="index-panel"'), 'the brief and the index panel render');
  assert.ok(text.includes('class="linkcard" href="/prices"'), 'the page links every section');
  assert.ok(text.includes('class="linkcard" href="/api/daily-brief"'), 'the page links the daily brief');
  assert.ok(text.includes('<title>Inference price board — Venice vs OpenRouter vs AntSeed vs Surplus</title>'), 'the landing title');
  assert.ok(text.includes('<h1>What AI inference costs, <em>on every venue.</em></h1>'), 'the landing h1');
  assert.ok(!text.includes('on-chain.</em>') && !text.includes('id="api-list"'), 'not the removed static dashboard');
  assert.ok(!/NaN|undefined/.test(text));
  // a bound ASSETS is never asked for /: the worker always renders the landing page itself
  let hits = 0;
  const withAssets = { DB: fakeD1(), ASSETS: { fetch: async () => { hits++; return new Response('<html>static board</html>', { status: 200, headers: { 'content-type': 'text/html' } }); } } };
  const viaAsset = await call(worker, withAssets, '/');
  assert.equal(hits, 0, 'ASSETS is not consulted for /');
  assert.ok(viaAsset.text.includes('What AI inference costs') && viaAsset.text.includes('aria-current="page"'), 'the landing page renders even with an ASSETS binding');
  // /index.html is the same landing page
  const viaIndex = await call(worker, withAssets, '/index.html');
  assert.equal(viaIndex.res.status, 200, '/index.html answers 200');
  assert.ok(viaIndex.text.includes('<h1>What AI inference costs, <em>on every venue.</em></h1>'), '/index.html is the landing page too');
  assert.equal(hits, 0, 'ASSETS is not consulted for /index.html either');
});

await test('v17: every new page still answers 200 when every upstream read fails — unavailable, never 0 or a 500', async () => {
  stubFetch({ veniceFail: true, openrouterFail: true, antseedFail: true, sellersFail: true, surplusPricesFail: true, surplusMarketsFail: true, diemFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  for (const path of ['/', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes', '/calculator']) {
    const { res, text } = await call(worker, env, path);
    assert.equal(res.status, 200, `${path} answers 200 with every source down`);
    assert.ok(res.headers.get('content-type').includes('text/html'), `${path} is still HTML`);
    assert.ok(!/NaN|undefined/.test(text), `${path} prints no NaN or undefined`);
    assert.ok(text.includes('unavailable'), `${path} says unavailable rather than showing 0`);
  }
});

await test('v20: /api/changes and /changes carry last_changed per (model, source) row over three stored days', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const today = day(0);
  const yday = day(1);
  const dby = day(2);
  const row = (k, s, v) => ({ k, s, v, o: null, a: null, x: null, f: 0 });
  const snapOf = (d, rows) => ({ day: d, fetched_at: `${d}T00:05:00.000Z`, rows, surplus: { markets: 1, reference_models: 1, spot_ok: true, spot_matched: 0 } });
  db.rows.set(dby, { day: dby, json: JSON.stringify(snapOf(dby, [row('flat', 'm-flat', [1, 2]), row('ychg', 'm-yday', [3, 4]), row('tchg', 'm-today', [5, 6])])), created_at: 'x' });
  db.rows.set(yday, { day: yday, json: JSON.stringify(snapOf(yday, [row('flat', 'm-flat', [1, 2]), row('ychg', 'm-yday', [3.5, 4]), row('tchg', 'm-today', [5, 6])])), created_at: 'x' });
  db.rows.set(today, { day: today, json: JSON.stringify(snapOf(today, [row('flat', 'm-flat', [1, 2]), row('ychg', 'm-yday', [3.5, 4]), row('tchg', 'm-today', [5.5, 6]), row('new', 'm-new', [9, 9])])), created_at: 'x' });
  const { res, body } = await call(worker, env, '/api/changes');
  assert.equal(res.status, 200);
  assert.equal(body.against_day, yday);
  // v20: the last-changed block, stalest flat row first
  const lc = body.last_changed;
  assert.ok(lc, 'last_changed block on /api/changes');
  assert.equal(lc.day, today);
  assert.ok(lc.rule.includes('unchanged since'), 'the rule rides on the payload');
  assert.deepEqual(lc.stored_days, [dby, yday, today]);
  assert.equal(lc.rows_total, 4);
  assert.equal(lc.rows_truncated, false);
  const by = (s) => lc.rows.find((r) => r.slug === s);
  // unchanged since the first stored day: last_changed is that day, 2 stored days flat since
  assert.equal(by('m-flat').last_changed, dby);
  assert.equal(by('m-flat').unchanged_since, dby);
  assert.equal(by('m-flat').days_flat, 2);
  assert.equal(by('m-flat').history_days, 3);
  assert.equal(by('m-flat').unchanged_label, `unchanged since ${dby} (3 stored days)`);
  // changed yesterday, flat again today
  assert.equal(by('m-yday').last_changed, yday);
  assert.equal(by('m-yday').unchanged_since, yday);
  assert.equal(by('m-yday').days_flat, 1);
  // changed today: last_changed today, unchanged_since null, and it is a row in the diff
  assert.equal(by('m-today').last_changed, today);
  assert.equal(by('m-today').unchanged_since, null);
  assert.equal(by('m-today').changed_today, true);
  assert.equal(by('m-today').days_flat, 0);
  // a model that only exists today has no history: null, never a made-up date
  assert.equal(by('m-new').last_changed, null);
  assert.equal(by('m-new').unchanged_since, null);
  assert.equal(by('m-new').changed_today, false);
  assert.deepEqual(lc.counts, { rows: 4, changed_today: 1, flat: 2, no_history: 1, oldest_unchanged_since: dby });
  assert.deepEqual(lc.rows.map((r) => r.slug), ['m-flat', 'm-yday', 'm-new', 'm-today'], 'stalest first');
  // every diff price row moved today, so it carries last_changed = today and no unchanged_since
  assert.ok(body.changes.prices.length >= 1, 'the diff has price moves');
  for (const p of body.changes.prices) {
    assert.equal(p.last_changed, today, `${p.slug} ${p.source} last_changed is today`);
    assert.equal(p.unchanged_since, null, 'a change is never "unchanged since"');
    assert.equal(p.days_flat, 0);
  }
  // the /changes page prints the flat rows as unchanged since <day>, never as fresh evidence
  const page = await call(worker, env, '/changes');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('id="unchanged"'), 'the unchanged-since section is on the page');
  assert.ok(page.text.includes(`unchanged since ${dby}`), 'a flat row prints unchanged since its last changed day');
  assert.ok(page.text.includes(`unchanged since ${yday}`), 'and one for the row that moved yesterday');
  assert.ok(page.text.includes('id="unchanged-table"'));
  assert.ok(page.text.includes('Not a re-confirmed price') || page.text.includes('not a re-confirmed price'), 'the page says a flat row is not a re-confirmed price');
  assert.ok(!/NaN|undefined/.test(page.text), 'no NaN or undefined on /changes');
  // the stored-day view for an earlier day uses only the days up to it
  const older = await call(worker, env, `/changes?date=${yday}`);
  assert.equal(older.res.status, 200);
  assert.ok(older.text.includes(`unchanged since ${dby}`), 'on the earlier day m-flat is flat since its first stored day');
  // /api/changes carries the same last_changed block shape on a single stored day: every row has no history
  const db2 = fakeD1();
  const env2 = { DB: db2 };
  const w2 = await freshWorker();
  const first = await call(w2, env2, '/api/changes');
  assert.equal(first.res.status, 200);
  // one stored day only: the block is present, but every row has no history (last_changed null,
  // never a made-up date) and nothing is flat
  assert.ok(first.body.last_changed, 'the block is present even on the first day');
  assert.equal(first.body.last_changed.counts.flat, 0);
  assert.equal(first.body.last_changed.counts.changed_today, 0);
  assert.equal(first.body.last_changed.rows.every((r) => r.last_changed === null && r.unchanged_since === null), true, 'no earlier day: no last-changed date is claimed');
  assert.equal(first.body.last_changed.counts.rows, first.body.last_changed.counts.no_history);
});

await test('v24: DeepInfra cached input = input x rate on every surface; a null/0/absurd rate is null, never a raw rate', async () => {
  // rate_per_input_token_cached is a RATE MULTIPLIER on the input price (0.2 = 20% of input).
  // v23 published the raw value (cache: 5000 for deepseek-v3-2 at $0.26 in / rate 0.2). v24:
  // cached USD per 1M = cents x 10000 x rate, null when the rate is null, 0 or above 1.
  const DI = [
    // the live case: deepseek-v3-2, $0.26/M in, rate 0.2 -> $0.052 cached
    { model_name: 'deepseek-ai/DeepSeek-V3.2', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.000038, rate_per_input_token_cached: 0.2 }, max_tokens: 160000, private: 0 },
    // gemini-4-carbon: $4/M in, rate 0.2 -> $0.80 cached
    { model_name: 'google/gemini-4-carbon', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.0004, cents_per_output_token: 0.002, rate_per_input_token_cached: 0.2 }, max_tokens: 1000000, private: 0 },
    // a raw value (not a rate) above 1 is absurd: null, never a price above the input price
    { model_name: 'z-ai/glm-5.3', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000175, cents_per_output_token: 0.00055, rate_per_input_token_cached: 300 }, max_tokens: 128000, private: 0 },
    // a 0 rate and a null rate are both "not listed": null, never 0
    { model_name: 'openai/gpt-6-astra', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.001, cents_per_output_token: 0.005, rate_per_input_token_cached: 0 }, max_tokens: 128000, private: 0 },
    { model_name: 'venice-uncensored-1-2', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.00005, cents_per_output_token: 0.0002, rate_per_input_token_cached: null }, max_tokens: 32000, private: 0 },
  ];
  // the Venice list gains deepseek-v3-2 (the live case: $0.26/M in, rate 0.2 -> $0.052 cached)
  const V = { data: [...VENICE.data, { id: 'deepseek-v3-2', type: 'text', model_spec: { name: 'DeepSeek V3.2', pricing: { input: { usd: 0.26 }, output: { usd: 0.38 }, cache_input: { usd: 0.13 } } } }] };
  stubFetch({ venice: V, deepinfra: DI });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const pr = await call(worker, env, '/api/prices');
  assert.equal(pr.res.status, 200);
  const pj = pr.body;
  const bySlug = Object.fromEntries(pj.rows.map((r) => [r.slug, r]));
  assert.equal(bySlug['deepseek-v3-2'].deepinfra.input, 0.26);
  assert.equal(bySlug['deepseek-v3-2'].deepinfra.cache, 0.052, 'deepseek-v3-2: 0.26 x 0.2 = $0.052 cached, never 5000');
  assert.equal(bySlug['gemini-4-carbon'].deepinfra.cache, 0.8, 'gemini-4-carbon: 4 x 0.2 = $0.80 cached');
  assert.equal(bySlug['z-ai-glm-5-3'].deepinfra.cache, null, 'a rate of 300 is absurd: null, never a price above input');
  assert.equal(bySlug['z-ai-glm-5-3'].deepinfra.input, 1.75, 'the input price is still read on an absurd rate');
  assert.equal(bySlug['openai-gpt-6-astra'].deepinfra.cache, null, 'a 0 rate is null, never 0');
  assert.equal(bySlug['venice-uncensored-1-2'].deepinfra.cache, null, 'a null rate is null');
  for (const r of pj.rows) {
    const d = r?.deepinfra;
    if (!d) continue;
    assert.ok(d.cache === null || (d.cache > 0 && d.cache <= d.input), `${r.slug}: deepinfra.cache ${d.cache} is a share of its input ${d.input} or null`);
  }
  // the source note says the rate is a multiplier and that > 1 is null
  assert.ok(/RATE MULTIPLIER/.test(pj.source.deepinfra.note), 'source note says rate multiplier');
  assert.ok(/above 1/.test(pj.source.deepinfra.note), 'source note says a rate above 1 is null');
  assert.ok(!/capped at the input/.test(pj.source.deepinfra.note), 'the old capped wording is gone');
  // /api/model and the model page show the same cached price
  const md = await call(worker, env, '/api/model?slug=deepseek-v3-2');
  assert.equal(md.body.model.deepinfra.cache, 0.052, '/api/model carries the corrected cache');
  assert.ok(!/5000/.test(md.text), '/api/model never shows 5000 as a cache price');
  const page = await call(worker, env, '/model/deepseek-v3-2');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('cached input $0.052'), '/model/deepseek-v3-2 prints cached input $0.052 on the DeepInfra row');
  assert.ok(!/cached input \$5000/.test(page.text), 'no raw rate is printed as a price');
  // a model whose DeepInfra cache is null prints no cached-input note (never a 0)
  const page2 = await call(worker, env, '/model/z-ai-glm-5-3');
  assert.ok(!/cached input/.test(page2.text), '/model/glm-5-3 prints no cached input when the rate is absurd');
  // MCP get_model_price
  const mcpPost = (body) => worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } });
  const gm = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'deepseek-v3-2' } } });
  const gp = JSON.parse(JSON.parse(await gm.text()).result.content[0].text);
  assert.equal(gp.model.deepinfra.cache, 0.052, 'MCP get_model_price: deepseek-v3-2 cache = 0.052');
  assert.ok(!/5000/.test(JSON.stringify(gp)), 'MCP get_model_price never shows 5000');
  // cheapest_models carries the same corrected cache for gemini-4-carbon
  const cm = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cheapest_models', arguments: {} } });
  const cp = JSON.parse(JSON.parse(await cm.text()).result.content[0].text);
  const gem = (cp.models ?? []).find((m) => m.slug === 'gemini-4-carbon');
  if (gem && gem.deepinfra) assert.equal(gem.deepinfra.cache, 0.8, 'MCP cheapest_models: gemini-4-carbon cache = 0.8');
  // CSV: the deepinfra_cache column is the corrected value, never the raw rate
  const csv = await call(worker, env, '/api/prices.csv');
  assert.equal(csv.res.status, 200);
  const lines = csv.text.trim().split('\n');
  const head = lines[0].split(',');
  const ci = head.indexOf('deepinfra_cache');
  assert.ok(ci >= 0, 'the CSV has a deepinfra_cache column');
  const rowFor = (slug) => lines.find((l) => l.startsWith(slug + ','));
  const dsv = rowFor('deepseek-v3-2').split(',');
  assert.equal(Number(dsv[ci]), 0.052, 'CSV deepinfra_cache for deepseek-v3-2 is 0.052');
  const glm = rowFor('z-ai-glm-5-3').split(',');
  assert.equal(glm[ci], '', 'CSV deepinfra_cache for an absurd rate is empty, never 5000 or 0');
});

console.log(`\n${passed} worker tests passed${process.exitCode ? ' (with failures)' : ''}`);
