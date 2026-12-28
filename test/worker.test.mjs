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

const VENICE = {
  data: [
    { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 }, cache_input: { usd: 0.25 } } } },
    { id: 'z-ai-glm-5-3', type: 'text', model_spec: { name: 'GLM 5.3', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
    { id: 'openai-gpt-6-astra', type: 'text', model_spec: { name: 'GPT-6 Astra', pricing: { input: { usd: 10 }, output: { usd: 50 } } } },
    { id: 'venice-uncensored-1-2', type: 'text', model_spec: { name: 'Venice Uncensored', pricing: { input: { usd: 0.5 }, output: { usd: 2 } } } },
    { id: 'image-only', type: 'image', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 1 } } } },
  ],
};
const OPENROUTER = {
  data: [
    { id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002' } },
    { id: 'z-ai/glm-5.3', name: 'Z.AI: GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
    { id: 'openai/gpt-6-astra', name: 'OpenAI: GPT-6 Astra', pricing: { prompt: '0.00001', completion: '0.00005' } },
    { id: 'z-ai/glm-5.3:free', name: 'Z.AI: GLM 5.3 (free)', pricing: { prompt: '0', completion: '0' } },
  ],
};
const ANTSEED_PRICES = {
  data: {
    total: 3,
    listings: [
      { seller: '0xaaa', seller_name: 'HallPass', model: 'openai-gpt-6-astra', input_usd_per_m: 0.04, output_usd_per_m: 0.2, trusted: true, live: true, health: 'healthy' },
      { seller: '0xbbb', seller_name: 'Venice.ai Proxy', model: 'openai-gpt-6-astra', input_usd_per_m: 0.05, output_usd_per_m: 0.25, trusted: true, live: true, health: 'healthy' },
      { seller: '0xaaa', seller_name: 'HallPass', model: 'z-ai-glm-5-3', input_usd_per_m: 0.2, output_usd_per_m: 0.6, trusted: true, live: true, health: 'healthy' },
      { seller: '0xccc', seller_name: 'Untrusted', model: 'z-ai-glm-5-3', input_usd_per_m: 0.001, output_usd_per_m: 0.001, trusted: false, live: true },
    ],
  },
  meta: { as_of_block: 76226966 },
};
const ANTSEED_SUMMARY = {
  data: { active_users: { sellers: 108 }, windows: { '24h': { buyers: 444, settled_usd: '12323.80' }, '7d': { settled_usd: '156701.72' } }, lifetime: { settles: 1327158 } },
  meta: { as_of_ts: 1798435507 },
};
const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

// in-memory D1 with just the statements the worker runs
function fakeD1() {
  const rows = new Map();
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) return rows.has(args[0]) ? { json: rows.get(args[0]).json } : null;
        if (/SELECT day FROM snapshots WHERE day = \?/.test(sql)) return rows.has(args[0]) ? { day: args[0] } : null;
        return null;
      },
      async all() {
        if (/SELECT day, json FROM snapshots ORDER BY day DESC LIMIT \?/.test(sql)) {
          const list = [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 60);
          return { results: list.map((r) => ({ day: r.day, json: r.json })) };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT OR IGNORE INTO snapshots/.test(sql)) {
          if (!rows.has(args[0])) rows.set(args[0], { day: args[0], json: args[1], created_at: args[2] });
        }
        return { success: true };
      },
    };
    return s;
  };
  return { rows, prepare: stmt };
}

function stubFetch(opts = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://api.venice.ai/')) {
      if (opts.veniceFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.venice ?? VENICE), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.startsWith('https://openrouter.ai/')) {
      if (opts.openrouterFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.openrouter ?? OPENROUTER), { status: 200 });
    }
    if (u.startsWith('https://antseedstats.com/api/v1/prices')) {
      if (opts.antseedFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.antseed ?? ANTSEED_PRICES), { status: 200 });
    }
    if (u.startsWith('https://antseedstats.com/api/v1/network/summary')) {
      if (opts.antseedFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(ANTSEED_SUMMARY), { status: 200 });
    }
    if (u.startsWith('https://mainnet.base.org') || u.includes('base-rpc') || u.includes('llamarpc')) {
      if (opts.diemFail) return new Response('down', { status: 503 });
      const body = JSON.parse(init.body || '{}');
      const data = body?.params?.[0]?.data;
      const result = data === '0x18160ddd' ? DIEM_SUPPLY_HEX : data === '0x817b1cd2' ? DIEM_STAKED_HEX : '0x';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
    }
    return new Response('not stubbed: ' + u, { status: 404 });
  };
  return calls;
}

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
  assert.equal(body.counts.venice_text_priced, 4);
  assert.equal(body.counts.matched_openrouter, 3);
  assert.equal(body.counts.matched_antseed, 2);
  const carbon = body.rows.find((r) => r.slug === 'gemini-4-carbon');
  assert.equal(carbon.venice.input, 5);
  assert.equal(carbon.openrouter.input, 4);
  assert.equal(carbon.openrouter.output, 20);
  assert.equal(carbon.cheapest.source, 'openrouter');
  assert.equal(carbon.gap_pct, 20);
  const astra = body.rows.find((r) => r.slug === 'openai-gpt-6-astra');
  assert.equal(astra.antseed.seller, 'HallPass');
  assert.equal(astra.antseed.sellers, 2, 'untrusted listing not counted');
  assert.equal(astra.cheapest.source, 'antseed');
  const glm = body.rows.find((r) => r.slug === 'z-ai-glm-5-3');
  assert.equal(glm.openrouter.id, 'z-ai/glm-5.3', 'base listing, not :free');
  assert.equal(glm.antseed.input, 0.2, 'untrusted 0.001 listing ignored');
  assert.equal(body.diem.unavailable, undefined);
  assert.ok(Math.abs(body.diem.supply - 37694.51) < 0.01);
  assert.ok(Math.abs(body.diem.staked - 29594.09) < 0.01);
  assert.equal(body.antseed.ok, true);
  assert.equal(body.antseed.sellers, 108);
  // today's snapshot was written on the first API request
  assert.equal(env.DB.rows.size, 1);
  const snap = JSON.parse([...env.DB.rows.values()][0].json);
  assert.equal(snap.day, new Date().toISOString().slice(0, 10));
  assert.equal(snap.rows.length, 4);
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

await test('GET /api/cheapest ranks matched models by cheapest blend', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { body } = await call(worker, env, '/api/cheapest?n=2');
  assert.equal(body.cheapest.length, 2);
  assert.equal(body.cheapest[0].slug, 'openai-gpt-6-astra');
  assert.equal(body.cheapest[0].source, 'antseed');
  assert.equal(body.cheapest[0].antseed.seller, 'HallPass');
  assert.ok(body.cheapest[0].blend <= body.cheapest[1].blend);
  assert.ok(body.blend_basis.includes('0.75'));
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
  assert.equal(b.body.rows.length, 4);
  assert.ok(Array.isArray(b.body.cheapest));
  assert.ok(b.body.changes);
  const csv = await call(worker, env, '/api/prices.csv');
  assert.equal(csv.res.headers.get('content-type'), 'text/csv; charset=utf-8');
  const lines = csv.text.trim().split('\n');
  assert.equal(lines.length, 5, 'header + 4 rows');
  assert.ok(lines[0].startsWith('slug,name,venice_in,venice_out,openrouter_in,openrouter_out,antseed_in,antseed_out'));
  assert.ok(lines.some((l) => l.startsWith('gemini-4-carbon,') && l.includes(',4,20,')));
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
  assert.equal(body.rows.length, 0);
  assert.equal(body.counts.venice_text_priced, 0);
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

await test('the board page is served from ASSETS at / and /api/* never goes to assets', async () => {
  stubFetch();
  const worker = await freshWorker();
  let assetHits = 0;
  const env = {
    DB: fakeD1(),
    ASSETS: { fetch: async (req) => { assetHits++; return new Response('<html>board</html>', { status: 200, headers: { 'content-type': 'text/html' } }); } },
  };
  const page = await call(worker, env, '/');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('board'));
  assert.equal(assetHits, 1);
  await call(worker, env, '/api/prices');
  assert.equal(assetHits, 1, 'api calls do not touch assets');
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

console.log(`\n${passed} worker tests passed${process.exitCode ? ' (with failures)' : ''}`);
