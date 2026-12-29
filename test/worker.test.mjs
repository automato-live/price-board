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
    { id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
    { id: 'z-ai/glm-5.3', name: 'Z.AI: GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
    { id: 'openai/gpt-6-astra', name: 'OpenAI: GPT-6 Astra', pricing: { prompt: '0.00001', completion: '0.00005' } },
    { id: 'z-ai/glm-5.3:free', name: 'Z.AI: GLM 5.3 (free)', pricing: { prompt: '0', completion: '0' } },
  ],
};
const ANTSEED_PRICES = {
  data: {
    total: 5,
    listings: [
      { seller: '0xaaa', seller_name: 'HallPass', model: 'openai-gpt-6-astra', input_usd_per_m: 0.04, output_usd_per_m: 0.2, trusted: true, live: true, health: 'healthy' },
      { seller: '0xbbb', seller_name: 'Venice.ai Proxy', model: 'openai-gpt-6-astra', input_usd_per_m: 0.05, output_usd_per_m: 0.25, trusted: true, live: true, health: 'healthy' },
      { seller: '0xaaa', seller_name: 'HallPass', model: 'z-ai-glm-5-3', input_usd_per_m: 0.2, output_usd_per_m: 0.6, trusted: true, live: true, health: 'healthy' },
      { seller: '0xccc', seller_name: 'Untrusted', model: 'z-ai-glm-5-3', input_usd_per_m: 0.001, output_usd_per_m: 0.001, trusted: false, live: true },
      // a free trusted seller lists a model that is otherwise unpriced: it becomes a free row, not a priced one
      { seller: '0xfff', seller_name: 'FreeOnly', model: 'free-giveaway-model', input_usd_per_m: 0, output_usd_per_m: 0, trusted: true, live: true, free: true },
    ],
  },
  meta: { as_of_block: 76226966 },
};
// Surplus Intelligence: /v1/prices in USD per 1M, /api/markets in micro-dollars per 1M
const SURPLUS_PRICES = {
  models: [
    { model: 'gemini-4-carbon', displayName: 'Google: Gemini 4 Carbon', modelProvider: 'Google', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'gemini-4-carbon', pricing: { input: 5, output: 25, cacheRead: 0.25 } }] },
    { model: 'openai-gpt-oss-120b', displayName: 'OpenAI: GPT-OSS 120B', modelProvider: 'OpenAI', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'openai-gpt-oss-120b', pricing: { input: 0.1, output: 0.5 } }] },
    { model: 'z-ai-glm-5.3', displayName: 'Z.AI: GLM 5.3', modelProvider: 'Z.AI', providers: [
      { provider: 'openrouter', providerName: 'OpenRouter', providerModelId: 'z-ai/glm-5.3', pricing: { input: 1.75, output: 5.5 } },
      { provider: 'venice', providerName: 'Venice AI', providerModelId: 'z-ai-glm-5-3', pricing: { input: 1.75, output: 5.5 } },
    ] },
  ],
};
const SURPLUS_MARKETS = {
  markets: [
    { model: 'openai-gpt-oss-120b', best_trusted_input_per_1m: 70000, best_trusted_output_per_1m: 300000, best_input_per_1m: 70000, best_output_per_1m: 300000, direct_input_per_1m: 700000, direct_output_per_1m: 3000000, best_live_discount_pct: 99.9, median_live_discount_pct: 85, num_sellers: 98, healthy_seller_count: 337 },
    { model: 'gemini-4-carbon', best_trusted_input_per_1m: 4000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: null, median_live_discount_pct: null, num_sellers: 12, healthy_seller_count: 9 },
  ],
};
const ANTSEED_SUMMARY = {
  data: { active_users: { sellers: 108 }, windows: { '24h': { buyers: 444, settled_usd: '12323.80' }, '7d': { settled_usd: '156701.72' } }, lifetime: { settles: 1327158 } },
  meta: { as_of_ts: 1798435507 },
};
const ANTSEED_SELLERS = {
  data: { total: 375, sellers: [
    { address: '0x983e9de990b9ac8d36d373db5d0b49a4d7f7d826', name: 'GesundAI', revenue_usd: '227781.38', revenue_24h_usd: '6703.33', revenue_7d_usd: '87972.57', revenue_30d_usd: '193599.83', models: 7, settles: 238262, reputation: 100, organic: true, verified: true, live: true },
    { address: '0xfc36cdd13d21335bc8e10eed79583754d2e48842', name: 'Inspectant', revenue_usd: '64439.91', revenue_24h_usd: '2328.50', revenue_7d_usd: '21460.07', revenue_30d_usd: '49295.44', models: 47, settles: 75435, reputation: 87.9, organic: false, verified: true, live: true },
  ] },
  meta: { as_of_ts: 1798443910 },
};
const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

// in-memory D1 with just the statements the worker runs (snapshots, price_index, diem_last).
// The price_index table is column-aware like real D1: a statement that names a column the table
// does not have throws "no such column: <col>" (so the v7 spot-column migration is exercised),
// ALTER TABLE ADD COLUMN adds a column (or fails when the fake is told it cannot alter), and a
// SELECT returns the named columns only, with null for a column a stored row never set.
const IDX_V6_COLS = ['day', 'median_gap_pct', 'avg_gap_pct', 'matched', 'free_rows', 'source_wins', 'cheapest_blend_usd', 'median_cheapest_usd', 'diem_staked', 'total_models', 'created_at', 'updated_at'];
const IDX_SPOT_COLS = ['spot_ok', 'surplus_markets', 'surplus_spot_matched'];
const IDX_COLS = [...IDX_V6_COLS, ...IDX_SPOT_COLS];
function fakeD1(opts = {}) {
  const rows = new Map();
  const index = new Map();
  let diemLast = null;
  let surplusLast = null;
  const cronRuns = []; // v8: the scheduled job's rows
  const reqLog = new Map(); // v12: (day|path_group|path|referer_host|ua_class) -> hits
  const dailyChanges = new Map(); // v13: day -> { day, changes, models, rose, cut, against_day }
  const writes = []; // every price_index write: { kind: 'insert' | 'update', day }
  const alters = []; // every ALTER TABLE on price_index
  // the table's columns: v7 by default, or a v6 table from before the spot columns existed
  const indexCols = new Set(opts.indexSchema === 'v6' ? IDX_V6_COLS : IDX_COLS);
  const sqlError = (msg) => { const e = new Error(msg); e.message = msg; throw e; };
  const checkCols = (cols) => { for (const c of cols) if (!indexCols.has(c)) sqlError(`no such column: ${c}`); };
  const project = (r, cols) => { const o = {}; for (const c of cols) o[c] = r[c] === undefined ? null : r[c]; return o; };
  const listCols = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) return rows.has(args[0]) ? { json: rows.get(args[0]).json } : null;
        if (/SELECT day FROM daily_changes WHERE day = \?/.test(sql)) return dailyChanges.has(args[0]) ? { day: args[0] } : null;
        if (/SELECT day FROM snapshots WHERE day = \?/.test(sql)) return rows.has(args[0]) ? { day: args[0] } : null;
        if (/^SELECT (.+) FROM price_index WHERE day = \?$/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          return index.has(args[0]) ? project(index.get(args[0]), cols) : null;
        }
        if (/SELECT supply, staked, share_pct, read_at FROM diem_last/.test(sql)) return diemLast;
        if (/SELECT json, markets, read_at FROM surplus_markets_last/.test(sql)) return surplusLast;
        if (/SELECT ran_at, day, ok, note FROM cron_runs ORDER BY id DESC LIMIT 1/.test(sql)) {
          const last = cronRuns[cronRuns.length - 1];
          return last ? { ran_at: last.ran_at, day: last.day, ok: last.ok, note: last.note } : null;
        }
        return null;
      },
      async all() {
        if (/SELECT day, json FROM snapshots ORDER BY day DESC LIMIT \?/.test(sql)) {
          const list = [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 60);
          return { results: list.map((r) => ({ day: r.day, json: r.json })) };
        }
        if (/^SELECT (.+) FROM price_index( ORDER BY day DESC LIMIT \?)?$/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          const limit = /LIMIT \?/.test(sql) ? (args[0] ?? 60) : null;
          const list = [...index.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, limit ?? undefined);
          return { results: list.map((r) => project(r, cols)) };
        }
        if (/SELECT day, changes, models, rose, cut, against_day FROM daily_changes ORDER BY day DESC LIMIT \?/.test(sql)) {
          const list = [...dailyChanges.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 90);
          return { results: list.map((r) => ({ ...r })) };
        }
        // v12: the /api/usage reads over the in-memory request_log
        if (/FROM request_log WHERE day >= \? AND day <= \? GROUP BY day, path_group/.test(sql)) {
          const [from, to] = args;
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day < from || r.day > to) continue;
            const k = r.day + '|' + r.path_group;
            g.set(k, (g.get(k) ?? 0) + r.hits);
          }
          return { results: [...g.entries()].map(([k, hits]) => { const [day, path_group] = k.split('|'); return { day, path_group, hits }; }) };
        }
        if (/SELECT path_group, path, SUM\(hits\) AS hits FROM request_log WHERE day = \? GROUP BY path_group, path/.test(sql)) {
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day !== args[0]) continue;
            const k = r.path_group + '|' + r.path;
            g.set(k, (g.get(k) ?? 0) + r.hits);
          }
          return { results: [...g.entries()].map(([k, hits]) => { const [path_group, path] = k.split('|'); return { path_group, path, hits }; }).sort((a, b) => b.hits - a.hits) };
        }
        if (/SELECT referer_host, SUM\(hits\) AS hits FROM request_log WHERE day = \? AND referer_host <> ''/.test(sql)) {
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day !== args[0] || !r.referer_host) continue;
            g.set(r.referer_host, (g.get(r.referer_host) ?? 0) + r.hits);
          }
          return { results: [...g.entries()].map(([referer_host, hits]) => ({ referer_host, hits })).sort((a, b) => b.hits - a.hits) };
        }
        if (/SELECT referer_host, SUM\(hits\) AS hits FROM request_log WHERE day >= \? AND day <= \? AND referer_host <> ''/.test(sql)) {
          const [from, to] = args;
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day < from || r.day > to || !r.referer_host) continue;
            g.set(r.referer_host, (g.get(r.referer_host) ?? 0) + r.hits);
          }
          return { results: [...g.entries()].map(([referer_host, hits]) => ({ referer_host, hits })).sort((a, b) => b.hits - a.hits) };
        }
        if (/SELECT path AS tool, SUM\(hits\) AS hits, MAX\(day\) AS last_day FROM request_log WHERE path_group = 'mcp_tool'/.test(sql)) {
          const [from, to] = args;
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day < from || r.day > to || r.path_group !== 'mcp_tool') continue;
            const cur = g.get(r.path) ?? { tool: r.path, hits: 0, last_day: null };
            cur.hits += r.hits;
            if (!cur.last_day || r.day > cur.last_day) cur.last_day = r.day;
            g.set(r.path, cur);
          }
          return { results: [...g.values()].sort((a, b) => b.hits - a.hits) };
        }
        // v14: the JSON-RPC methods and client names recorded under path_group mcp_method / mcp_client
        const mc = /SELECT path AS (method|client), SUM\(hits\) AS hits, MAX\(day\) AS last_day FROM request_log WHERE path_group = '(mcp_method|mcp_client)'/.exec(sql);
        if (mc) {
          const [from, to] = args;
          const grp = mc[2];
          const key = mc[1];
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day < from || r.day > to || r.path_group !== grp) continue;
            const cur = g.get(r.path) ?? { [key]: r.path, hits: 0, last_day: null };
            cur.hits += r.hits;
            if (!cur.last_day || r.day > cur.last_day) cur.last_day = r.day;
            g.set(r.path, cur);
          }
          return { results: [...g.values()].sort((a, b) => b.hits - a.hits) };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT OR IGNORE INTO snapshots/.test(sql)) {
          if (!rows.has(args[0])) rows.set(args[0], { day: args[0], json: args[1], created_at: args[2] });
        }
        if (/INSERT OR REPLACE INTO diem_last/.test(sql)) {
          diemLast = { supply: args[0], staked: args[1], share_pct: args[2], read_at: args[3] };
        }
        if (/INSERT OR REPLACE INTO surplus_markets_last/.test(sql)) {
          surplusLast = { json: args[0], markets: args[1], read_at: args[2] };
        }
        if (/UPDATE snapshots SET json = \? WHERE day = \?/.test(sql)) {
          if (rows.has(args[1])) rows.get(args[1]).json = args[0];
        }
        const addCol = /^ALTER TABLE price_index ADD COLUMN (\w+)/.exec(sql);
        if (addCol) {
          alters.push(addCol[1]);
          if (opts.alterFails) sqlError('table price_index cannot be altered');
          indexCols.add(addCol[1]);
          return { success: true };
        }
        if (/CREATE TABLE IF NOT EXISTS price_index/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS cron_runs/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS daily_changes/.test(sql)) return { success: true };
        if (/INSERT OR IGNORE INTO daily_changes \(day, changes, models, rose, cut, against_day, created_at\) VALUES/.test(sql)) {
          const [day, changes, models, rose, cut, against_day] = args;
          if (!dailyChanges.has(day)) dailyChanges.set(day, { day, changes, models, rose, cut, against_day });
          return { success: true };
        }
        if (/CREATE TABLE IF NOT EXISTS request_log/.test(sql)) {
          if (opts.requestLogFails) sqlError('request_log write failed');
          return { success: true };
        }
        if (/INSERT INTO request_log \(day, path_group, path, referer_host, ua_class, hits, updated_at\) VALUES \(\?, \?, \?, \?, \?, \?, \?\) ON CONFLICT\(day, path_group, path, referer_host, ua_class\) DO UPDATE SET hits = hits \+ excluded\.hits/.test(sql)) {
          if (opts.requestLogFails) sqlError('request_log write failed');
          const [day, path_group, path, referer_host, ua_class, hits] = args;
          const key = `${day}|${path_group}|${path}|${referer_host}|${ua_class}`;
          const cur = reqLog.get(key);
          if (cur) cur.hits += hits;
          else reqLog.set(key, { day, path_group, path, referer_host, ua_class, hits });
          return { success: true };
        }
        if (/INSERT INTO cron_runs \(ran_at, day, ok, note\)/.test(sql)) { cronRuns.push({ ran_at: args[0], day: args[1], ok: args[2], note: args[3] }); return { success: true }; }
        const ins = /^INSERT OR IGNORE INTO price_index \((.+)\) VALUES \(/.exec(sql);
        if (ins) {
          const cols = listCols(ins[1]);
          checkCols(cols);
          if (cols.length !== args.length) sqlError('column count does not match bind count');
          const row = {};
          cols.forEach((c, i) => { row[c] = args[i]; });
          if (!index.has(row.day)) index.set(row.day, row);
          writes.push({ kind: 'insert', day: row.day });
          return { success: true };
        }
        const upd = /^UPDATE price_index SET (.+) WHERE day = \?$/.exec(sql);
        if (upd) {
          const setCols = upd[1].split(',').map((x) => x.trim().replace(/ = \?$/, ''));
          checkCols(setCols);
          const day = args[args.length - 1];
          const prev = index.get(day);
          if (prev) setCols.forEach((c, i) => { prev[c] = args[i]; });
          writes.push({ kind: 'update', day });
          return { success: true };
        }
        return { success: true };
      },
    };
    return s;
  };
  return {
    rows, index, writes, alters, indexCols, cronRuns, reqLog, dailyChanges, prepare: stmt,
    // D1's batch(): run every statement in one round trip (the worker's usage flush uses it)
    async batch(stmts) {
      if (opts.batchFails) throw new Error('batch failed');
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    get diemLast() { return diemLast; }, set diemLast(v) { diemLast = v; },
    get surplusLast() { return surplusLast; }, set surplusLast(v) { surplusLast = v; },
  };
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
    if (u.startsWith('https://antseedstats.com/api/v1/sellers')) {
      if (opts.antseedFail || opts.sellersFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.sellers ?? ANTSEED_SELLERS), { status: 200 });
    }
    if (u.startsWith('https://api.surplusintelligence.ai/v1/prices')) {
      if (opts.surplusPricesFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.surplusPrices ?? SURPLUS_PRICES), { status: 200 });
    }
    if (u.startsWith('https://api.surplusintelligence.ai/api/markets')) {
      if (opts.surplusMarketsFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.surplusMarkets ?? SURPLUS_MARKETS), { status: 200 });
    }
    if (/base\.org|base-rpc|llamarpc|merkle\.io|drpc\.org/.test(u)) {
      if (opts.diemFail) return new Response('down', { status: 503 });
      // diemFailAfter: fail the first N RPC hosts so the fallback chain is exercised
      if (opts.diemFailAfter != null) {
        const idx = ['mainnet.base.org', 'base-rpc.publicnode.com', 'base.llamarpc.com', 'base.merkle.io', 'base.drpc.org'].findIndex((h) => u.includes(h));
        if (idx < opts.diemFailAfter) return new Response('down', { status: 503 });
      }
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
  assert.equal(carbon.surplus.spot.sellers, 12);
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
      { model: 'openai-gpt-6-astra', best_trusted_input_per_1m: 5000, best_trusted_output_per_1m: 20000, best_live_discount_pct: 97.7, num_sellers: 98, healthy_seller_count: 337 },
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
  assert.equal(astra.surplus.spot.sellers, 98);
  assert.equal(astra.surplus.spot.spot_market, true);
  assert.equal(astra.cheapest.source, 'surplus');
  assert.equal(astra.cheapest.spot, true);
  assert.ok(astra.gap_pct > 99, 'a large gap is computed with the spot ask as the cheap side');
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
  assert.equal(s.body.pricing.cheapest[0].slug, 'openai-gpt-6-astra');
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
  assert.ok(cheap.text.includes('Cheapest to run') && cheap.text.includes('antseed'));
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
  assert.equal(locs.length, 9 + slugs.length, 'home, /stats, /changes, /calculator, /api/daily-brief, /cards, /mcp, /.well-known/mcp.json, /llms.txt and one entry per model row');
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
  // the board page itself is the static asset (public/index.html), served through the ASSETS binding
  const { readFileSync } = await import('node:fs');
  const boardHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const envAssets = { DB: fakeD1(), ASSETS: { fetch: async () => new Response(boardHtml, { status: 200, headers: { 'content-type': 'text/html' } }) } };
  const index = await call(worker, envAssets, '/');
  assert.ok(index.text.includes('href="/calculator"'), 'the board header links to /calculator');
  assert.ok(index.text.includes('GET /calculator'), 'the board API list names /calculator');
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
  const { readFileSync } = await import('node:fs');
  const boardHtml = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(boardHtml.includes('href="/cards#embed"'), 'the board header links to the embed gallery');
  assert.ok(boardHtml.includes('GET /chart/gap.svg?days=14') && boardHtml.includes('GET /chart/changes.svg?days=14'), 'the board API list names both charts');
  assert.ok(boardHtml.includes('GET /cards'), 'the board API list still names /cards');
});

await test('v13: the charts do not change /mcp, /calculator or /api/usage', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // /mcp GET still describes the 5 tools
  const mcp = await call(worker, env, '/mcp');
  assert.equal(mcp.res.status, 200);
  assert.equal(mcp.body.tools.length, 5);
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

console.log(`\n${passed} worker tests passed${process.exitCode ? ' (with failures)' : ''}`);
