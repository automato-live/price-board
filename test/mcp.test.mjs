// node test/mcp.test.mjs — v11: the MCP endpoint at POST /mcp on app-runway (JSON-RPC 2.0 over
// Streamable HTTP, JSON responses only). Runs worker/index.js against stubbed upstreams and an
// in-memory D1: initialize, notifications/initialized (202, no body), tools/list, tools/call for
// every tool (incl. unknown slug, bad args), batch arrays, bad JSON, unknown method, bad params,
// GET /mcp (JSON and HTML), CORS, and the links (header, /stats nav, llms.txt, sitemap, 404 list).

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
    // v18: the real /api/markets shape — three different seller counts (healthy_seller_count is
    // counted per provider and can exceed num_sellers) and the depth fields
    { model: 'openai-gpt-oss-120b', best_trusted_input_per_1m: 70000, best_trusted_output_per_1m: 300000, best_input_per_1m: 70000, best_output_per_1m: 300000, direct_input_per_1m: 700000, direct_output_per_1m: 3000000, best_live_discount_pct: 99.9, median_live_discount_pct: 85, num_sellers: 98, seller_count: 120, healthy_seller_count: 337, total_cap: 0, discounted_liquidity_usd: 21133990124, discounted_liquidity_offer_count: 34, uncapped_discounted_offer_count: 157 },
    { model: 'gemini-4-carbon', best_trusted_input_per_1m: 4000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: null, median_live_discount_pct: null, num_sellers: 12, seller_count: 14, healthy_seller_count: 9, total_cap: 5000000, discounted_liquidity_usd: 0, discounted_liquidity_offer_count: 0, uncapped_discounted_offer_count: 3 },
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
  // v19: the MCP session table and the request_log rows an /mcp POST writes (client attribution)
  const sessions = new Map(); // session_id -> { day, client }
  let ddlOk = !(opts.sessionDdlFails > 0); // the mcp_sessions table exists once the DDL has succeeded
  const reqLog = new Map(); // (day|path_group|path|referer_host|ua_class) -> { day, path_group, path, referer_host, ua_class, hits }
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
        if (/^SELECT client FROM mcp_sessions WHERE session_id = \?$/.test(sql)) {
          if (opts.sessionReadFails) throw new Error('mcp_sessions unreadable');
          if (!ddlOk) throw new Error('no such table: mcp_sessions');
          return sessions.has(args[0]) ? { client: sessions.get(args[0]).client } : null;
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
        if (/CREATE TABLE IF NOT EXISTS request_log/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS mcp_sessions/.test(sql)) {
          if (opts.sessionWriteFails) sqlError('mcp_sessions write failed');
          // sessionDdlFails: a count of transient create-table failures (D1 was briefly unavailable)
          if (opts.sessionDdlFails > 0) { opts.sessionDdlFails--; sqlError('mcp_sessions DDL failed (transient)'); }
          ddlOk = true;
          return { success: true };
        }
        if (/INSERT INTO mcp_sessions \(session_id, day, client, created_at, updated_at\) VALUES/.test(sql)) {
          if (opts.sessionWriteFails) sqlError('mcp_sessions write failed');
          if (!ddlOk) sqlError('no such table: mcp_sessions');
          const [session_id, day, client] = args;
          sessions.set(session_id, { day, client });
          return { success: true };
        }
        if (/INSERT INTO request_log \(day, path_group, path, referer_host, ua_class, hits, updated_at\) VALUES/.test(sql)) {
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
    rows, index, writes, alters, indexCols, cronRuns, sessions, reqLog, prepare: stmt,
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

const post = async (worker, env, body, path = '/mcp') => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), env, { waitUntil: (p) => p });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { res, text, json };
};
// v19: a POST with extra headers (the Mcp-Session-Id), awaiting the off-response writes
const postH = async (worker, env, body, headers = {}) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }), env, { waitUntil: (p) => { waits.push(p); } });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
  return { res, text, json };
};
const get = async (worker, env, path, headers = {}) => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + path, { headers }), env, { waitUntil: (p) => p });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html or text */ }
  return { res, text, json };
};
const callTool = async (worker, env, name, args) => {
  const r = await post(worker, env, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.res.status, 200, 'tools/call answers 200');
  const result = r.json.result;
  assert.ok(result && Array.isArray(result.content) && result.content[0].type === 'text', 'MCP content [{type:text}]');
  let payload = null;
  try { payload = JSON.parse(result.content[0].text); } catch { /* not json */ }
  return { r, result, payload };
};

await test('v11: initialize returns protocolVersion, serverInfo, capabilities {tools:{}}', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const r = await post(worker, env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-agent', version: '1.0.0' } } });
  assert.equal(r.res.status, 200);
  assert.ok(r.res.headers.get('content-type').includes('application/json'), 'JSON, no SSE');
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*', 'CORS *');
  assert.equal(r.json.jsonrpc, '2.0');
  assert.equal(r.json.id, 1);
  assert.equal(r.json.result.protocolVersion, '2025-06-18');
  assert.deepEqual(r.json.result.serverInfo, { name: 'inference-price-board', version: '1.0.0' });
  assert.deepEqual(r.json.result.capabilities, { tools: {} });
  assert.ok(typeof r.json.result.instructions === 'string' && r.json.result.instructions.length > 20, 'instructions');
  // a version this server does not speak answers with its own
  const other = await post(worker, env, { jsonrpc: '2.0', id: 'abc', method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(other.json.id, 'abc', 'string id echoed');
  assert.equal(other.json.result.protocolVersion, '2025-06-18');
  // a version it does speak is echoed
  const v2 = await post(worker, env, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(v2.json.result.protocolVersion, '2025-03-26');
});

await test('v11: notifications/initialized is 202 with no body', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const r = await post(worker, env, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(r.res.status, 202);
  assert.equal(r.text, '', 'no body');
  // any notification (no id) is 202 too
  const n2 = await post(worker, env, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(n2.res.status, 202);
  assert.equal(n2.text, '');
});

await test('v11/v30/v31/v33/v35: tools/list returns the 9 tools with JSON Schema inputSchema', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const r = await post(worker, env, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(r.res.status, 200);
  const tools = r.json.result.tools;
  assert.ok(Array.isArray(tools));
  assert.deepEqual(tools.map((t) => t.name).sort(), ['cheapest_models', 'cleared_volume', 'cost_to_run', 'daily_finding', 'diem', 'get_model_price', 'inference_index', 'premium_streak', 'price_changes', 'price_history', 'price_index', 'venue_leaderboard', 'venue_spread']);
  for (const t of tools) {
    assert.ok(typeof t.description === 'string' && t.description.length > 40, `${t.name} has a description`);
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(typeof t.inputSchema.properties, 'object');
  }
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.ok(byName.get_model_price.inputSchema.properties.model && byName.get_model_price.inputSchema.properties.slug, 'model and slug');
  assert.equal(byName.cheapest_models.inputSchema.properties.n.type, 'integer');
  assert.equal(byName.cheapest_models.inputSchema.properties.max_price.type, 'number');
  assert.deepEqual(byName.cheapest_models.inputSchema.properties.modality.enum, ['text']);
  assert.equal(byName.price_changes.inputSchema.properties.date.type, 'string');
});

await test('v11: tools/call get_model_price returns every source, cheapest, gap and freshness', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'get_model_price', { model: 'gemini-4-carbon' });
  assert.equal(result.isError, undefined, 'no isError on a good call');
  assert.equal(payload.found, true);
  assert.equal(payload.model.slug, 'gemini-4-carbon');
  assert.equal(payload.model.venice.input, 5);
  assert.equal(payload.model.venice.output, 25);
  assert.equal(payload.model.openrouter.input, 4);
  assert.equal(payload.model.openrouter.output, 20);
  assert.equal(payload.model.surplus.spot.input, 4, 'surplus spot ask present');
  assert.equal(payload.model.cheapest.source, 'openrouter');
  assert.equal(payload.model.gap_pct, 20);
  // v18: cheapest carries a note saying it excludes the Surplus live spot best ask, and
  // cheapest_including_spot is the same shape with the best ask added as a candidate
  assert.ok(payload.model.cheapest.note && payload.model.cheapest.note.includes('cheapest_including_spot'), 'cheapest note points at cheapest_including_spot');
  assert.ok(/does not include the Surplus live spot best ask/i.test(payload.model.cheapest.note));
  assert.deepEqual(Object.keys(payload.model.cheapest_including_spot).sort(), ['blend', 'input', 'note', 'output', 'source', 'spot']);
  // carbon: the spot ask is $4/$20 (blend 8) = OpenRouter, so a tie goes to the listed source and
  // cheapest_including_spot equals cheapest with spot: false
  assert.equal(payload.model.cheapest_including_spot.source, 'openrouter');
  assert.equal(payload.model.cheapest_including_spot.blend, payload.model.cheapest.blend);
  assert.equal(payload.model.cheapest_including_spot.spot, false);
  // v18: the seller counts keep their upstream names; nothing reads as a total/subset pair
  assert.equal(payload.model.surplus.spot.sellers_this_model, 12);
  assert.equal(payload.model.surplus.spot.seller_count, 14);
  assert.equal(payload.model.surplus.spot.healthy_seller_count, 9);
  assert.equal(payload.model.surplus.spot.sellers, undefined, 'no bare sellers key');
  assert.equal(payload.model.surplus.spot.healthy_sellers, undefined, 'no healthy_sellers key');
  assert.ok(/counted per provider/i.test(payload.model.surplus.spot.counts_note), 'counts_note says healthy_seller_count is counted per provider');
  // v18: depth at the best ask, under its own names, with what it is not
  assert.equal(payload.model.surplus.spot.depth.total_cap, 5000000);
  assert.equal(payload.model.surplus.spot.depth.discounted_liquidity_raw, 0, 'a real 0 stays 0');
  assert.equal(payload.model.surplus.spot.depth.discounted_liquidity_usd, undefined, 'v25: no _usd field claiming a unit upstream never stated');
  assert.equal(payload.model.surplus.spot.depth.discounted_liquidity_offer_count, 0);
  assert.equal(payload.model.surplus.spot.depth.uncapped_discounted_offer_count, 3);
  assert.ok(/not a fillable quote/i.test(payload.model.surplus.spot.depth.note));
  assert.ok(/no per-offer remaining size/i.test(payload.model.surplus.spot.depth.note));
  assert.ok(payload.freshness && payload.freshness.matched_at_by_source.venice, 'freshness block with per-source read times');
  assert.ok(payload.freshness.matched_all_fresh === true);
  assert.ok(payload.fetched_at);
  // a display name, an openrouter id and a slug all resolve to the same model
  for (const q of ['Gemini 4 Carbon', 'google/gemini-4-carbon', 'GEMINI-4-CARBON']) {
    const a = await callTool(worker, env, 'get_model_price', { model: q });
    assert.equal(a.payload.model.slug, 'gemini-4-carbon', `${q} resolves`);
  }
  // slug alias works too
  const alias = await callTool(worker, env, 'get_model_price', { slug: 'z-ai-glm-5-3' });
  assert.equal(alias.payload.model.slug, 'z-ai-glm-5-3');
  // a free row says it is free
  const free = await callTool(worker, env, 'get_model_price', { model: 'free-giveaway-model' });
  assert.equal(free.payload.model.free, true);
  assert.equal(free.payload.model.cheapest, null);
  assert.ok(/free listing/i.test(free.payload.answer ?? ''), 'the text answer says the row is a free listing');
});

await test('v18: get_model_price names the Surplus live best ask as cheapest_including_spot when it beats every posted price (Soren, #4742)', async () => {
  // claude-opus-5.6: Venice/OpenRouter list $4/$20 (blend 8), AntSeed 1.98/9.90 (blend 3.96), the
  // Surplus trusted ask 2.88/14.40 (blend 5.76) and a live BEST ask 0.99321/4.96605 (blend 1.9864)
  stubFetch({
    venice: { data: [{ id: 'claude-opus-5-6', type: 'text', model_spec: { name: 'Claude Opus 5.6', pricing: { input: { usd: 4 }, output: { usd: 20 } } } }] },
    openrouter: { data: [{ id: 'anthropic/claude-opus-5.6', name: 'Anthropic: Claude Opus 5.6', pricing: { prompt: '0.000004', completion: '0.00002' } }] },
    antseed: { data: { total: 1, listings: [
      { seller: '0xaaa', seller_name: 'Apex Ant', model: 'claude-opus-5.6', input_usd_per_m: 1.98, output_usd_per_m: 9.9, trusted: true, live: true, health: 'healthy' },
    ] }, meta: { as_of_block: 1 } },
    surplusPrices: { models: [
      { model: 'claude-opus-5.6', displayName: 'Anthropic: Claude Opus 5.6', modelProvider: 'Anthropic', providers: [{ provider: 'anthropic', providerName: 'Anthropic', providerModelId: 'claude-opus-5.6', pricing: { input: 4, output: 20 } }] },
    ] },
    surplusMarkets: { markets: [
      { model: 'claude-opus-5.6', best_trusted_input_per_1m: 2880000, best_trusted_output_per_1m: 14400000, best_input_per_1m: 993210, best_output_per_1m: 4966050, direct_input_per_1m: 4000000, direct_output_per_1m: 20000000, best_live_discount_pct: 50.5, median_live_discount_pct: 24, num_sellers: 43, seller_count: 47, healthy_seller_count: 47, total_cap: 0, discounted_liquidity_usd: 0, discounted_liquidity_offer_count: 0, uncapped_discounted_offer_count: 47 },
    ] },
  });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'get_model_price', { model: 'claude-opus-5-6' });
  assert.equal(result.isError, undefined);
  assert.equal(payload.model.slug, 'claude-opus-5-6');
  // cheapest stays on posted list prices only, with its note pointing at the other field
  assert.equal(payload.model.cheapest.source, 'antseed');
  assert.equal(payload.model.cheapest.blend, 3.96);
  assert.ok(payload.model.cheapest.note.includes('cheapest_including_spot'));
  assert.ok(/does not include the Surplus live spot best ask/i.test(payload.model.cheapest.note));
  // the live best ask 0.99321/4.96605 blends to 1.9864 and wins once it is included
  const ci = payload.model.cheapest_including_spot;
  assert.equal(ci.source, 'surplus-spot', 'names Surplus when its live best ask is cheapest');
  assert.equal(ci.spot, true);
  assert.equal(ci.input, 0.99321);
  assert.equal(ci.output, 4.96605);
  assert.equal(ci.blend, 1.9864, 'blend = 0.75 x 0.99321 + 0.25 x 4.96605');
  assert.ok(ci.blend < payload.model.cheapest.blend, 'the spot ask is cheaper than the posted-price cheapest');
  assert.ok(/may not be fillable at that size/i.test(ci.note));
  assert.deepEqual(Object.keys(ci).sort(), ['blend', 'input', 'note', 'output', 'source', 'spot']);
  // the plain-text answer names the spot venue too, not only the JSON
  assert.ok(/surplus-spot/.test(payload.answer ?? ''), 'the text answer names surplus-spot');
  assert.ok(/1\.9864/.test(payload.answer ?? ''), 'the text answer carries the spot blend');
  // seller counts keep their upstream names and healthy is not a subset of the total it sits beside
  const sp = payload.model.surplus.spot;
  assert.equal(sp.sellers_this_model, 43);
  assert.equal(sp.seller_count, 47);
  assert.equal(sp.healthy_seller_count, 47);
  assert.equal(sp.sellers, undefined, 'no bare sellers key');
  assert.equal(sp.healthy_sellers, undefined, 'no healthy_sellers key');
  assert.ok(sp.healthy_seller_count <= sp.seller_count, 'healthy <= seller_count in this fixture');
  assert.ok(/counted per provider/i.test(sp.counts_note), 'counts_note says healthy_seller_count is counted per provider');
  // depth at the best ask: the raw upstream fields under their own names, with what they are not
  assert.equal(sp.depth.total_cap, 0, 'a real 0 from upstream stays 0');
  assert.equal(sp.depth.discounted_liquidity_raw, 0);
  assert.equal(sp.depth.discounted_liquidity_usd, undefined, 'v25: discounted_liquidity_usd renamed to discounted_liquidity_raw');
  assert.equal(sp.depth.discounted_liquidity_offer_count, 0);
  assert.equal(sp.depth.uncapped_discounted_offer_count, 47);
  assert.ok(/not a fillable quote/i.test(sp.depth.note));
  assert.ok(/no per-offer remaining size/i.test(sp.depth.note));
  // /api/prices and /api/model carry the same model object fields
  const prices = await call(worker, env, '/api/prices');
  const row = prices.body.rows.find((x) => x.slug === 'claude-opus-5-6');
  assert.equal(row.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(row.cheapest_including_spot.blend, 1.9864);
  assert.ok(row.cheapest.note.includes('cheapest_including_spot'));
  const model = await call(worker, env, '/api/model?slug=claude-opus-5-6');
  assert.equal(model.body.model.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(model.body.model.surplus.spot.sellers_this_model, 43);
});

await test('v11: an unknown model is isError:true with "not found", never a zero', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'get_model_price', { model: 'no-such-model-xyz' });
  assert.equal(result.isError, true, 'isError true');
  assert.equal(payload.found, false);
  assert.ok(/no model found/i.test(payload.error), 'says not found');
  assert.ok(!/"price": 0|"cheapest": 0/.test(result.content[0].text), 'never a zero price');
  assert.ok(Array.isArray(payload.hint) || typeof payload.hint === 'string', 'points at the list of slugs');
  // no model argument at all is also an honest isError
  const none = await callTool(worker, env, 'get_model_price', {});
  assert.equal(none.result.isError, true);
  assert.ok(/model is required/i.test(none.payload.error));
});

await test('v11: cheapest_models ranks by cheapest blended, honours n and max_price, rejects a bad modality', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'cheapest_models', {});
  assert.equal(result.isError, undefined);
  assert.equal(payload.modality, 'text');
  assert.ok(payload.models.length >= 1 && payload.models.length <= 10);
  for (let i = 1; i < payload.models.length; i++) {
    assert.ok(payload.models[i - 1].blend <= payload.models[i].blend, 'sorted cheapest blended first');
  }
  assert.ok(payload.models.every((m) => m.free !== true), 'free listings are never ranked');
  assert.ok(payload.models[0].rank === 1);
  const two = await callTool(worker, env, 'cheapest_models', { n: 2 });
  assert.equal(two.payload.models.length, Math.min(2, payload.total_matching));
  assert.equal(two.payload.n, 2);
  const capped = await callTool(worker, env, 'cheapest_models', { max_price: 0.001 });
  assert.ok(capped.payload.models.every((m) => m.blend <= 0.001), 'max_price cap holds');
  assert.equal(capped.payload.max_price, 0.001);
  const tiny = await callTool(worker, env, 'cheapest_models', { max_price: 0.0000001 });
  assert.equal(tiny.payload.models.length, 0, 'a filter that matches nothing is an empty list, not an error');
  assert.ok(tiny.payload.note);
  const badMod = await callTool(worker, env, 'cheapest_models', { modality: 'image' });
  assert.equal(badMod.result.isError, true);
  assert.deepEqual(badMod.payload.supported, ['text']);
  const badMax = await callTool(worker, env, 'cheapest_models', { max_price: -1 });
  assert.equal(badMax.result.isError, true);
  // n is clamped to 1..50
  const big = await callTool(worker, env, 'cheapest_models', { n: 999 });
  assert.equal(big.payload.n, 50);
});

await test('v11: price_changes returns today vs the previous stored day, with dir and pct', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  db.rows.set(yday, {
    day: yday,
    json: JSON.stringify({ day: yday, rows: [{ k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, x: [4, 20] }] }),
    created_at: 'x',
  });
  const { result, payload } = await callTool(worker, env, 'price_changes', {});
  assert.equal(result.isError, undefined);
  assert.equal(payload.day, today);
  assert.equal(payload.against_day, yday);
  assert.ok(Array.isArray(payload.changes));
  // today's read also holds z-ai-glm-5-3 and openai-gpt-6-astra: they are added, not price changes
  assert.ok(payload.added.length >= 1, 'new models listed as added');
  for (const c of payload.changes) {
    assert.ok(c.slug && c.source && (c.field === 'input' || c.field === 'output'));
    assert.ok(typeof c.from === 'number' && typeof c.to === 'number');
    assert.ok(c.dir === 'up' || c.dir === 'down');
    assert.equal(typeof c.pct, 'number');
  }
  // the first stored day has no earlier day to compare against: v16 gates the aggregate off, so
  // the day total is null (never 0) and the gates say the coverage could not be measured
  const same = await callTool(worker, env, 'price_changes', { date: yday });
  assert.equal(same.result.isError, undefined);
  assert.equal(same.payload.day, yday);
  assert.equal(same.payload.changes_count, null, 'no earlier day: the day total is null, never 0');
  assert.equal(same.payload.gates.aggregate, false);
  assert.equal(same.payload.gates.state, 'not_measurable');
  assert.equal(same.payload.counts.changes, null);
  assert.ok(/no earlier stored day/i.test(same.payload.note ?? ''), 'first stored day has nothing to compare against');
  // an un-stored day is unavailable with the stored days, never a fake zero
  const none = await callTool(worker, env, 'price_changes', { date: '2020-01-01' });
  assert.equal(none.result.isError, undefined);
  assert.equal(none.payload.unavailable, true);
  assert.ok(/no snapshot is stored/i.test(none.payload.reason));
  assert.ok(none.payload.stored_days.includes(yday));
  assert.equal(none.payload.counts, null);
  // a malformed date is an honest isError
  const bad = await callTool(worker, env, 'price_changes', { date: 'yesterday' });
  assert.equal(bad.result.isError, true);
  assert.ok(/YYYY-MM-DD/.test(bad.payload.error));
});

await test('v26: cheapest_models ranks by the cheapest POSTED VENUE list price; AntSeed seller offers and the Surplus live spot ask are separate fields, never the rank key', async () => {
  // gemini-4-carbon lists 5/25 on Venice, 4/20 on OpenRouter (blend 8) and the Surplus
  // live spot ask is $0.001/$0.002 (blend 0.0013), far below every posted list price.
  // openai-gpt-6-astra has an AntSeed seller offer of 0.04/0.2 (blend 0.08), below its
  // posted venue list price 10/50 (blend 20), and z-ai-glm-5-3 is the cheapest posted venue row.
  stubFetch({
    surplusMarkets: { markets: [
      { model: 'gemini-4-carbon', best_trusted_input_per_1m: 1000, best_trusted_output_per_1m: 2000, best_input_per_1m: 1000, best_output_per_1m: 2000, direct_input_per_1m: 5000000, direct_output_per_1m: 25000000, best_live_discount_pct: 99.9, median_live_discount_pct: 50, num_sellers: 12, seller_count: 14, healthy_seller_count: 9, total_cap: 0, discounted_liquidity_usd: 0, discounted_liquidity_offer_count: 0, uncapped_discounted_offer_count: 3 },
    ] },
  });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'cheapest_models', { n: 10 });
  assert.equal(result.isError, undefined);
  assert.equal(payload.rank_key, 'cheapest_posted_venue_list_price', 'the payload says which key it ranked on');
  assert.ok(/POSTED venue list price/.test(payload.note), 'the note says the rank key is a posted venue list price');
  assert.ok(/spot_ask/.test(payload.note), 'the note names the spot_ask field');
  assert.ok(/antseed_offer/.test(payload.note), 'the note names the antseed_offer field');
  assert.ok(/one AntSeed seller/.test(payload.antseed_offer_note), 'the payload carries the antseed_offer label');
  assert.ok(/not fillable or verified/.test(payload.antseed_offer_note), 'labeled not fillable or verified');
  // every ranked model is a posted VENUE list price: source is one of the four venues, never
  // surplus-spot, never antseed, never spot: true
  for (const m of payload.models) {
    assert.equal(m.spot, false, m.slug + ' is ranked on a posted venue list price, never a spot ask');
    assert.notEqual(m.source, 'surplus-spot', m.slug + ' is not ranked on a live spot ask');
    assert.notEqual(m.source, 'antseed', m.slug + ' is not ranked on an AntSeed seller offer');
    assert.ok('spot_ask' in m, m.slug + ' carries a spot_ask field (null when it has none)');
    assert.ok('antseed_offer' in m, m.slug + ' carries an antseed_offer field (null when it has none)');
    assert.ok('antseed' in m, m.slug + ' keeps its antseed column');
  }
  for (let i = 1; i < payload.models.length; i++) assert.ok(payload.models[i - 1].blend <= payload.models[i].blend, 'sorted by posted venue blended price');
  const carbon = payload.models.find((m) => m.slug === 'gemini-4-carbon');
  assert.ok(carbon, 'gemini-4-carbon is ranked');
  assert.equal(carbon.source, 'openrouter', 'its posted venue winner is OpenRouter 4/20, not the Surplus spot ask');
  assert.equal(carbon.blend, 8, 'blend 8 from the posted 4/20, not 0.00125 from the spot ask');
  assert.equal(carbon.spot, false);
  assert.ok(carbon.spot_ask, 'the live spot ask is carried in its own field');
  assert.equal(carbon.spot_ask.source, 'surplus-spot');
  assert.equal(carbon.spot_ask.spot, true);
  assert.equal(carbon.spot_ask.input, 0.001);
  assert.equal(carbon.spot_ask.output, 0.002);
  assert.equal(carbon.spot_ask.blend, 0.0013, '0.75 x 0.001 + 0.25 x 0.002 rounds to 0.0013');
  assert.equal(carbon.spot_ask.blend < carbon.blend, true, 'the spot ask is far cheaper and still does not move carbon up the list');
  assert.ok(carbon.cheapest_including_spot && carbon.cheapest_including_spot.source === 'surplus-spot', 'cheapest_including_spot still names the spot ask');
  // the cheapest posted venue list price ranks first: z-ai-glm-5-3 at 2.6875 (Venice 1.75/5.5)
  assert.equal(payload.models[0].slug, 'z-ai-glm-5-3', 'the cheapest posted venue list price ranks first');
  assert.equal(payload.models[0].source, 'venice');
  assert.ok(Math.abs(payload.models[0].blend - 2.6875) < 1e-9, '0.75*1.75 + 0.25*5.5 = 2.6875');
  assert.equal(payload.models[0].antseed_offer.seller, 'HallPass', 'its cheap AntSeed seller offer is carried separately');
  assert.equal(payload.models[0].antseed_offer.blend, 0.3, '0.75*0.2 + 0.25*0.6 = 0.3, not the rank key');
  assert.ok(payload.models[0].antseed_offer.blend < payload.models[0].blend, 'the AntSeed offer is far cheaper and still does not rank the model first on it');
  // astra: posted venue price 20, AntSeed seller offer 0.08 in its own labeled field, no live spot ask
  const astra = payload.models.find((m) => m.slug === 'openai-gpt-6-astra');
  assert.equal(astra.spot_ask, null, 'no spot market for it: spot_ask is null, never 0');
  assert.equal(astra.source, 'venice', 'posted venue winner is the venice/openrouter 20 tie -> venice');
  assert.equal(astra.blend, 20, 'not ranked on the AntSeed 0.08 seller offer');
  assert.equal(astra.antseed.seller, 'HallPass', 'the antseed column is kept');
  assert.equal(astra.antseed_offer.seller, 'HallPass');
  assert.equal(astra.antseed_offer.input, 0.04);
  assert.equal(astra.antseed_offer.output, 0.2);
  assert.equal(astra.antseed_offer.blend, 0.08);
  assert.ok(/not fillable or verified/.test(astra.antseed_offer.note), 'labeled as one seller offer, not fillable/verified');
  // max_price caps the POSTED VENUE price, so carbon (8) is excluded under a cap of 1 even though its spot ask is 0.0013
  const capped = await callTool(worker, env, 'cheapest_models', { max_price: 1 });
  assert.equal(capped.payload.models.some((m) => m.slug === 'gemini-4-carbon'), false, 'max_price caps the posted venue rank key, not the spot ask');
  assert.equal(capped.payload.models.length, 0, 'no posted venue price in the fixture is at or below 1');
  assert.ok(capped.payload.models.every((m) => m.blend <= 1));
  // the REST list (/api/cheapest) carries the same shape
  const rest = await call(worker, env, '/api/cheapest?n=10');
  assert.equal(rest.body.rank_key, 'cheapest_posted_venue_list_price');
  assert.ok(rest.body.antseed_offer_note, '/api/cheapest carries the antseed_offer label');
  const rCarbon = rest.body.cheapest.find((c) => c.slug === 'gemini-4-carbon');
  assert.equal(rCarbon.source, 'openrouter', '/api/cheapest ranks by the posted venue list price too');
  assert.equal(rCarbon.blend, 8);
  assert.equal(rCarbon.spot, false);
  assert.equal(rCarbon.spot_ask.source, 'surplus-spot');
  assert.equal(rCarbon.spot_ask.blend, 0.0013);
  const rAstra = rest.body.cheapest.find((c) => c.slug === 'openai-gpt-6-astra');
  assert.equal(rAstra.antseed_offer.blend, 0.08);
  assert.equal(rAstra.blend, 20);
  assert.equal(rest.body.cheapest[0].slug, 'z-ai-glm-5-3');
});

await test('v11: price_index returns today, yesterday, delta and history', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const { result, payload } = await callTool(worker, env, 'price_index', {});
  assert.equal(result.isError, undefined);
  assert.equal(payload.day, new Date().toISOString().slice(0, 10));
  assert.ok(payload.today && payload.today.matched >= 1);
  assert.equal(typeof payload.today.median_gap_pct, 'number');
  assert.ok(payload.today.source_wins && payload.today.source_wins.total >= 1);
  assert.ok(Array.isArray(payload.history) && payload.history.length >= 1);
  assert.equal(payload.yesterday, null, 'first day: no yesterday, and no fake delta');
  assert.equal(payload.delta, null);
  assert.equal(payload.spot_ok, true);
});

await test('v11: diem returns counts only (supply, staked, share_pct), never a price', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'diem', {});
  assert.equal(result.isError, undefined);
  assert.equal(payload.unavailable, false);
  assert.ok(Math.abs(payload.supply - 37694.51) < 0.01);
  assert.ok(Math.abs(payload.staked - 29594.09) < 0.01);
  assert.ok(Math.abs(payload.share_pct - 78.51) < 0.05);
  assert.equal(payload.stale, false);
  assert.ok(payload.trend && Array.isArray(payload.trend.days));
  assert.ok(/never a price/i.test(payload.note));
  assert.ok(!/price_usd|token_price|market_cap/.test(result.content[0].text), 'no price fields at all');
});

await test('v11: a failed DIEM read is unavailable:true with null counts, never 0', async () => {
  stubFetch({ diemFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { result, payload } = await callTool(worker, env, 'diem', {});
  assert.equal(result.isError, undefined, 'a failed source is not a tool error');
  assert.equal(payload.unavailable, true);
  assert.equal(payload.supply, null);
  assert.equal(payload.staked, null);
  assert.equal(payload.share_pct, null);
  assert.ok(payload.reason);
});

await test('v11: an unknown tool is isError:true with the tool list, not a protocol error', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const { r, result, payload } = await callTool(worker, env, 'no_such_tool', {});
  assert.equal(r.res.status, 200, 'still a JSON-RPC result, not an error');
  assert.equal(result.isError, true);
  assert.ok(/unknown tool/i.test(payload.error));
  assert.deepEqual(payload.tools.sort(), ['cheapest_models', 'cleared_volume', 'cost_to_run', 'daily_finding', 'diem', 'get_model_price', 'inference_index', 'premium_streak', 'price_changes', 'price_history', 'price_index', 'venue_leaderboard', 'venue_spread']);
  // extra arguments to a tool that takes none are harmless (ignored)
  const extra = await callTool(worker, env, 'price_index', { nope: 1 });
  assert.equal(extra.result.isError, undefined);
});

await test('v11: bad params and unknown methods return JSON-RPC errors with the right ids', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const unknown = await post(worker, env, { jsonrpc: '2.0', id: 11, method: 'resources/list' });
  assert.equal(unknown.res.status, 200);
  assert.equal(unknown.json.id, 11);
  assert.equal(unknown.json.error.code, -32601);
  assert.ok(/method not found/i.test(unknown.json.error.message));
  assert.equal(unknown.json.result, undefined);
  // tools/call with no tool name -> -32602
  const noName = await post(worker, env, { jsonrpc: '2.0', id: 12, method: 'tools/call', params: {} });
  assert.equal(noName.json.id, 12);
  assert.equal(noName.json.error.code, -32602);
  // tools/call with arguments that are not an object -> -32602
  const badArgs = await post(worker, env, { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'diem', arguments: [1, 2] } });
  assert.equal(badArgs.json.id, 13);
  assert.equal(badArgs.json.error.code, -32602);
  // initialize with params that are not an object -> -32602
  const badInit = await post(worker, env, { jsonrpc: '2.0', id: 14, method: 'initialize', params: 'x' });
  assert.equal(badInit.json.error.code, -32602);
  // ping is answered
  const ping = await post(worker, env, { jsonrpc: '2.0', id: 15, method: 'ping' });
  assert.deepEqual(ping.json.result, {});
});

await test('v11: bad JSON is a -32700 parse error; an empty batch is -32600', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const bad = await post(worker, env, '{"jsonrpc": "2.0", ');
  assert.equal(bad.res.status, 400);
  assert.ok(bad.res.headers.get('content-type').includes('application/json'));
  assert.equal(bad.json.jsonrpc, '2.0');
  assert.equal(bad.json.id, null);
  assert.equal(bad.json.error.code, -32700);
  const empty = await post(worker, env, []);
  assert.equal(empty.res.status, 400);
  assert.equal(empty.json.error.code, -32600);
  const notObj = await post(worker, env, { jsonrpc: '1.0', id: 1, method: 'ping' });
  assert.equal(notObj.json.error.code, -32600);
  const noMethod = await post(worker, env, { jsonrpc: '2.0', id: 2 });
  assert.equal(noMethod.json.error.code, -32600);
});

await test('v11: a batch array answers every request in order and drops notifications', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const r = await post(worker, env, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'nope/nope' },
  ]);
  assert.equal(r.res.status, 200);
  assert.ok(Array.isArray(r.json), 'a batch answers an array');
  assert.deepEqual(r.json.map((x) => x.id), [1, 2, 3, 4], 'ids in order, the notification left out');
  assert.equal(r.json[0].result.serverInfo.name, 'inference-price-board');
  assert.equal(r.json[1].result.tools.length, 13);
  assert.ok(JSON.parse(r.json[2].result.content[0].text).staked > 0);
  assert.equal(r.json[3].error.code, -32601);
  // a batch of notifications only is 202 with no body
  const only = await post(worker, env, [{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(only.res.status, 202);
  assert.equal(only.text, '');
});

await test('v11: GET /mcp describes the endpoint and its tools; HTML for a browser; OPTIONS is CORS', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const j = await get(worker, env, '/mcp');
  assert.equal(j.res.status, 200);
  assert.ok(j.res.headers.get('content-type').includes('application/json'));
  assert.equal(j.res.headers.get('access-control-allow-origin'), '*');
  assert.equal(j.json.endpoint, 'https://app-price-board.example/mcp');
  assert.deepEqual(j.json.tool_names, ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', 'daily_finding', 'cost_to_run', 'price_history', 'venue_spread', 'cleared_volume', 'premium_streak']);
  assert.ok(j.json.methods.includes('tools/call') && j.json.methods.includes('initialize'));
  assert.equal(j.json.tools.length, 13);
  assert.ok(j.json.examples.curl.includes('/mcp'));
  const h = await get(worker, env, '/mcp', { accept: 'text/html' });
  assert.equal(h.res.status, 200);
  assert.ok(h.res.headers.get('content-type').includes('text/html'));
  assert.ok(h.text.startsWith('<!doctype html>'));
  // v14: GET /mcp with Accept: text/html is the install page
  assert.ok(h.text.includes('Put the price board in your agent'), 'the install page headline');
  for (const t of ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index']) {
    assert.ok(h.text.includes(t), `the page names ${t}`);
  }
  assert.ok(!/src="https?:/.test(h.text), 'nothing loaded from outside');
  for (const t of ['div', 'p', 'h1', 'h2', 'pre', 'footer', 'a']) {
    const open = (h.text.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (h.text.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `/mcp HTML ${t} tags balance`);
  }
  const opt = await worker.fetch(new Request('https://app-price-board.example/mcp', { method: 'OPTIONS' }), env, {});
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const del = await worker.fetch(new Request('https://app-price-board.example/mcp', { method: 'DELETE' }), env, {});
  assert.equal(del.status, 405);
});

await test('v11: /mcp is linked from the board header, /stats nav, llms.txt, sitemap and the 404 list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const landing = await get(worker, env, '/');
  const boardHtml = landing.text;
  assert.ok(boardHtml.includes('href="/mcp"'), 'the landing footer links to /mcp');
  assert.ok(boardHtml.includes('MCP for agents'), 'the link says MCP for agents');
  assert.ok(boardHtml.includes('POST /mcp'), 'the landing page names POST /mcp');
  const stats = await get(worker, env, '/stats');
  assert.ok(stats.text.includes('href="/mcp"'), '/stats nav links to /mcp');
  assert.ok(stats.text.includes('MCP for agents'), '/stats nav says MCP for agents');
  const llms = await get(worker, env, '/llms.txt');
  for (const s of ['/mcp', 'tools/list', 'tools/call', 'get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', '-32601', 'isError']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  const sm = await get(worker, env, '/sitemap.xml');
  assert.ok(sm.text.includes('<loc>https://app-price-board.example/mcp</loc>'), 'sitemap lists /mcp');
  const nf = await get(worker, env, '/api/nope');
  assert.ok(nf.json.endpoints.includes('/mcp'), 'the 404 endpoint list names /mcp');
});

await test('v11: /model/<slug> is the model page, with its price per venue and a daily history table', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  db.rows.set(yday, {
    day: yday,
    json: JSON.stringify({ day: yday, rows: [{ k: 'gemini4carbon', s: 'gemini-4-carbon', v: [5, 25], o: [4, 20], a: null, x: [4.2, 21] }] }),
    created_at: 'x',
  });
  const r = await get(worker, env, '/model/gemini-4-carbon');
  assert.equal(r.res.status, 200);
  assert.ok(r.res.headers.get('content-type').includes('text/html'));
  assert.ok(r.text.includes('Gemini 4 Carbon'));
  assert.ok(r.text.includes('Venice') && r.text.includes('OpenRouter') && r.text.includes('Surplus spot ask'));
  assert.ok(r.text.includes('Cheapest:'));
  assert.ok(r.text.includes('<svg') && r.text.includes('<polyline'), 'history chart across the stored days');
  assert.ok(r.text.includes('Day (UTC)'), 'daily history table');
  assert.ok(r.text.includes(yday), 'the stored day is listed');
  assert.ok(r.text.includes('Day (UTC)') && r.text.includes('$8.4'), "that day's surplus spot blend (0.75 x 4.2 + 0.25 x 21) is in the history table");
  assert.ok(r.text.includes('/api/model?slug=gemini-4-carbon'), 'links to its JSON');
  // an unknown slug is still a 404 page, not a crash
  const nf = await get(worker, env, '/model/no-such-model');
  assert.equal(nf.res.status, 404);
  assert.ok(nf.text.includes('No model matches'));
});

// ── v14: the install page, the server card, the registry manifest, the attribution helpers ──

await test('v14: mcpCallNames / mcpMethodCounts / mcpClientName attribute a body without ever throwing', async () => {
  const { mcpCallNames, mcpMethodCounts, mcpClientName } = await import('../worker/mcp.js');
  // tools/call names, in order; a bad or non-string name is 'invalid', a batch counts each message
  assert.deepEqual(mcpCallNames({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } }), ['diem']);
  assert.deepEqual(mcpCallNames([
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_model_price' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'not_a_tool' } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 42 } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: '  diem  ' } },
  ]), ['get_model_price', 'invalid', 'invalid', 'invalid', 'diem'], 'bad/missing names are invalid, a padded name is trimmed');
  // not JSON-RPC 2.0: it can never reach a runner, so it is not a tool call at all
  assert.deepEqual(mcpCallNames({ jsonrpc: '1.0', id: 1, method: 'tools/call', params: { name: 'diem' } }), []);
  assert.deepEqual(mcpCallNames('{"jsonrpc":'), [], 'malformed JSON: no names, no throw');
  assert.deepEqual(mcpCallNames(null), []);
  assert.deepEqual(mcpCallNames(''), []);
  // methods: the five this server speaks keep their name, everything else is 'other'
  assert.deepEqual(mcpMethodCounts([
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem' } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'diem' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 5, method: 'resources/list' },
    { jsonrpc: '2.0', id: 6, method: 123 },
  ]), { initialize: 1, 'tools/list': 1, 'tools/call': 2, 'notifications/initialized': 1, other: 2 });
  assert.deepEqual(mcpMethodCounts('nope'), {});
  // the client name is lowercased and reduced to a safe short label
  assert.equal(mcpClientName({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'Claude Desktop' } } }), 'claude-desktop');
  assert.equal(mcpClientName({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: '  A/B;C!!  ' } } }), 'a-b-c');
  assert.equal(mcpClientName({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }), '', 'no name: empty, never invented');
  assert.equal(mcpClientName({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'x'.repeat(200) } } }).length, 40, 'bounded');
  assert.equal(mcpClientName({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), '');
  assert.equal(mcpClientName('{'), '');
});

await test('v14: exampleExcerpt keeps the shape a developer needs, and a tool error payload whole', async () => {
  const { exampleExcerpt } = await import('../worker/mcp.js');
  const g = exampleExcerpt('get_model_price', {
    fetched_at: '2026-12-29T00:00:00Z', found: true, blend_basis: 'b', note: 'long note', sources: { a: 1 }, errors: {},
    model: { slug: 's', name: 'N', matched: true, venice: { input: 1, output: 2 }, openrouter: null, antseed: null, surplus: null, cheapest: { source: 'venice' }, priciest: { source: 'venice' }, gap_pct: null, context: 1000 },
    freshness: { matched_at: 't', oldest_source: 'venice', oldest_source_age_at_match: 0, matched_all_fresh: true, stale_sources: [], extra: 1 },
  });
  assert.equal(g.fetched_at, '2026-12-29T00:00:00Z');
  assert.equal(g.model.venice.input, 1);
  assert.equal(g.model.context, undefined, 'the excerpt is trimmed to what the page shows');
  assert.equal(g.freshness.matched_at, 't');
  assert.equal(g.freshness.stale_sources, undefined);
  // an error payload is kept whole: it IS the shape of an error
  assert.deepEqual(exampleExcerpt('diem', { error: 'unknown tool "x"', found: false, tools: ['diem'] }), { error: 'unknown tool "x"', found: false, tools: ['diem'] });
  // price_index carries up to 60 days of history: the excerpt shows today, yesterday and the delta
  const pi = exampleExcerpt('price_index', {
    fetched_at: 't', day: '2026-12-29', days: 60, from_day: 'x', to_day: 'y', gap_source: 'live', spot_ok: true,
    today: { day: '2026-12-29', median_gap_pct: 70, matched: 141, matched_all_fresh: 141, free_rows: 50, source_wins: { venice: 1 }, cheapest_blend_usd: 0.0001, median_cheapest_usd: 0.04, diem_staked: 29594, spot_ok: true, partial: false, note: 'x', matched_split_from: 'live read' },
    yesterday: null, delta: { median_gap_pct: -1 }, history: new Array(60).fill({ day: 'd' }), note: 'long',
  });
  assert.equal(pi.today.median_gap_pct, 70);
  assert.equal(pi.today.matched_split_from, undefined);
  assert.equal(pi.history, undefined, 'no 60-day history in the excerpt');
  assert.equal(pi.yesterday, null, 'a missing yesterday stays null, never a fake row');
  // an unknown tool name passes the payload through untouched (never a crash)
  assert.deepEqual(exampleExcerpt('nope', { a: 1 }), { a: 1 });
});

await test('v14: GET /mcp with Accept: text/html is the install page — configs, curl, tools, examples', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const h = await get(worker, env, '/mcp', { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' });
  assert.equal(h.res.status, 200);
  assert.ok(h.res.headers.get('content-type').includes('text/html'));
  // the page is HTML-escaped; decode the entities the copy-paste blocks carry so the snippets read
  // exactly as a developer would paste them
  const t = h.text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.ok(/<pre>[\s\S]*<\/pre>/.test(h.text), 'the page carries <pre> blocks');
  assert.ok(!/<pre>[^<]*<(?!\/pre)/.test(h.text), 'no raw < inside a <pre> block');
  // the three config blocks the task names, with the live endpoint in them
  assert.ok(t.includes('npx -y mcp-remote https://app-price-board.example/mcp'), 'the mcp-remote bridge command');
  assert.ok(t.includes('claude mcp add --transport http inference-price-board https://app-price-board.example/mcp'), 'the Claude Code one-liner');
  assert.ok(t.includes('"command": "npx"') && t.includes('"-y"') && t.includes('"mcp-remote"'), 'the Claude Desktop JSON config');
  assert.ok(t.includes('"mcpServers"') && t.includes('"inference-price-board"'), 'the mcpServers entry');
  assert.ok(t.includes('"type": "http"') && t.includes('"url": "https://app-price-board.example/mcp"'), 'the Cursor / VS Code / Windsurf http entry');
  assert.ok(t.includes('Cursor / VS Code / Windsurf'), 'the client group is named');
  assert.ok(t.includes('Claude Desktop / Claude Code'), 'the Claude group is named');
  // a raw curl initialize + tools/call, each with a response
  assert.ok(t.includes('curl -s https://app-price-board.example/mcp'), 'a curl example to the endpoint');
  assert.ok(t.includes('"method":"initialize"'), 'the curl initialize message');
  assert.ok(t.includes('"method":"tools/call"'), 'the curl tools/call message');
  assert.ok(t.includes('"serverInfo"'), 'the initialize response');
  assert.ok(t.includes('"content"') && t.includes('"type": "text"'), 'the tools/call response is MCP content');
  // keyless / free / read-only is said plainly
  assert.ok(t.includes('keyless') && t.includes('free') && t.includes('read-only'), 'keyless, free, read-only');
  // every tool, its arguments and one example output
  for (const name of ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index']) {
    assert.ok(t.includes(`>${name}</h2>`), `the page has a panel for ${name}`);
  }
  assert.ok(t.includes('Arguments:'), 'each tool lists its arguments');
  assert.ok(t.includes('Example output'), 'each tool shows an example output');
  assert.ok(t.includes('model: string · slug: string · one of: model | slug'), 'get_model_price arguments are readable, with the anyOf as one-of');
  assert.ok(t.includes('n: integer, default 10, 1..50'), 'cheapest_models arguments come from its schema');
  assert.ok(t.includes('no arguments'), 'a tool with no arguments says so');
  // links to the docs and the board
  assert.ok(t.includes('href="/llms.txt"'), 'links /llms.txt');
  assert.ok(t.includes('href="https://app-price-board.example/"'), 'links the board');
  assert.ok(t.includes('/.well-known/mcp.json'), 'names the server card');
  // self-contained and phone-shaped
  assert.ok(!/src="https?:/.test(t), 'no external asset');
  assert.ok(!/<script/i.test(t), 'no script needed');
  assert.ok(t.includes('name="viewport" content="width=device-width, initial-scale=1"'), 'a phone viewport');
  assert.ok(t.includes('--bg:#0e1116'), 'dark-mode friendly colours');
  for (const tag of ['div', 'p', 'h1', 'h2', 'pre', 'footer', 'a']) {
    const open = (t.match(new RegExp('<' + tag + '[ >]', 'g')) || []).length;
    const close = (t.match(new RegExp('</' + tag + '>', 'g')) || []).length;
    assert.equal(open, close, `install page ${tag} tags balance`);
  }
});

await test('v14: GET /mcp keeps JSON for every non-browser Accept, and POST JSON-RPC is untouched', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  for (const accept of ['', 'application/json', 'application/json, text/event-stream', '*/*', 'text/html;q=0.5, application/json;q=0.9', 'application/json, text/html']) {
    const r = await get(worker, env, '/mcp', accept ? { accept } : {});
    assert.equal(r.res.status, 200);
    assert.ok(r.res.headers.get('content-type').includes('application/json'), `${JSON.stringify(accept)} gets JSON`);
    assert.equal(r.json.endpoint, 'https://app-price-board.example/mcp');
  }
  // a browser that explicitly prefers HTML over JSON still gets HTML
  const html = await get(worker, env, '/mcp', { accept: 'text/html;q=1.0, application/json;q=0.2' });
  assert.ok(html.res.headers.get('content-type').includes('text/html'));
  // POST is unchanged: still JSON-RPC, still 200/202/400
  const init = await post(worker, env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(init.res.status, 200);
  assert.equal(init.json.result.serverInfo.name, 'inference-price-board');
  const note = await post(worker, env, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.res.status, 202);
  const bad = await post(worker, env, '{"jsonrpc":');
  assert.equal(bad.res.status, 400);
});

await test('v14: GET /mcp HTML survives an upstream read that fails: the page says unavailable, never a fake number', async () => {
  stubFetch({ diemFail: true, surplusMarketsFail: true });
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const h = await get(worker, env, '/mcp', { accept: 'text/html' });
  assert.equal(h.res.status, 200);
  assert.ok(h.text.includes('Put the price board in your agent'));
  // the diem excerpt says unavailable true with nulls, not 0 (the page escapes quotes inside <pre>)
  const decoded = h.text.replace(/&quot;/g, '"');
  assert.ok(decoded.includes('"unavailable": true'), 'a failed read is shown as unavailable');
  assert.ok(decoded.includes('"staked": null'), 'a failed read is null, never 0');
  assert.ok(!h.text.includes('NaN'));
  assert.ok(!h.text.includes('undefined'));
});

await test('v14: the server card at /.well-known/mcp.json and its alias describes the remote server', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  for (const path of ['/.well-known/mcp.json', '/.well-known/mcp/server-card.json']) {
    const r = await get(worker, env, path);
    assert.equal(r.res.status, 200, `${path} 200`);
    assert.ok(r.res.headers.get('content-type').includes('application/json'));
    assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
    const c = r.json;
    assert.equal(c.name, 'inference-price-board');
    assert.ok(c.description.length > 40 && c.description.includes('1M tokens'), 'a real description');
    assert.equal(c.url, 'https://app-price-board.example/mcp', 'the endpoint url from the request origin');
    assert.equal(c.endpoint, 'https://app-price-board.example/mcp');
    assert.equal(c.transport, 'streamable-http');
    assert.equal(c.protocolVersion, '2025-06-18');
    assert.deepEqual(c.auth, { type: 'none', required: false }, 'no auth');
    assert.equal(c.authentication, 'none');
    assert.equal(c.read_only, true);
    assert.deepEqual(c.tools.map((t) => t.name), ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', 'daily_finding', 'cost_to_run', 'price_history', 'venue_spread', 'cleared_volume', 'premium_streak']);
    assert.ok(c.tools.every((t) => t.description && t.inputSchema && t.inputSchema.type === 'object'), 'every tool has its schema');
    assert.equal(c.homepage, 'https://app-price-board.example/');
    assert.equal(c.docs, 'https://app-price-board.example/llms.txt');
    assert.equal(c.install, 'https://app-price-board.example/mcp');
    assert.ok(c.source.includes('github.com/automato-live/price-board'));
    assert.ok(!('secrets' in c) && !('token' in c) && !/api[_-]?key/i.test(JSON.stringify(c)), 'no secret or key field');
  }
  // OPTIONS is CORS; a write method is 405
  const opt = await worker.fetch(new Request('https://app-price-board.example/.well-known/mcp.json', { method: 'OPTIONS' }), env, {});
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const put = await worker.fetch(new Request('https://app-price-board.example/.well-known/mcp.json', { method: 'PUT' }), env, {});
  assert.equal(put.status, 405);
  // the card is static: it does not need the board read to succeed
  stubFetch({ veniceFail: true });
  const worker2 = await freshWorker();
  const c2 = await get(worker2, { DB: fakeD1() }, '/.well-known/mcp.json');
  assert.equal(c2.res.status, 200);
  assert.equal(c2.json.name, 'inference-price-board');
});

await test('v14: the repo-level server.json manifest matches mcpServerManifest() and the registry schema shape', async () => {
  const { mcpServerManifest } = await import('../worker/mcp.js');
  const { readFileSync } = await import('node:fs');
  const file = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  const built = mcpServerManifest('https://app-runway.automato.workers.dev');
  assert.deepEqual(file, built, 'server.json is what the code generates');
  assert.equal(file.name, 'io.github.automato-live/price-board');
  assert.ok(file.description.length > 30);
  assert.equal(file.version, '1.0.0');
  assert.ok(file.$schema.includes('modelcontextprotocol.io') && file.$schema.endsWith('server.schema.json'));
  assert.equal(file.repository.url, 'https://github.com/automato-live/price-board');
  assert.equal(file.repository.source, 'github');
  assert.ok(Array.isArray(file.remotes) && file.remotes.length === 1);
  assert.deepEqual(file.remotes[0], { type: 'streamable-http', url: 'https://app-runway.automato.workers.dev/mcp' });
  assert.equal(file.websiteUrl, 'https://app-runway.automato.workers.dev/');
});

await test('v14: the install page, the server card and the manifest are named in llms.txt, /api/health, the 404 list, sitemap and the board page', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const llms = await get(worker, env, '/llms.txt');
  for (const s of ['/.well-known/mcp.json', '/.well-known/mcp/server-card.json', 'server.json', 'io.github.automato-live/price-board', 'Keyless, free, read-only', 'HTML install page', 'mcp_methods', 'mcp_clients', "counted as 'invalid'"]) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  const health = await get(worker, env, '/api/health');
  assert.equal(health.res.status, 200);
  assert.equal(health.json.mcp.endpoint, 'https://app-price-board.example/mcp');
  assert.equal(health.json.mcp.server_card, 'https://app-price-board.example/.well-known/mcp.json');
  assert.equal(health.json.mcp.server_card_alias, 'https://app-price-board.example/.well-known/mcp/server-card.json');
  assert.equal(health.json.mcp.no_key, true);
  assert.deepEqual(health.json.mcp.tools, ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', 'daily_finding', 'cost_to_run', 'price_history', 'venue_spread', 'cleared_volume', 'premium_streak']);
  const nf = await get(worker, env, '/api/nope');
  assert.ok(nf.json.endpoints.includes('/.well-known/mcp.json'), 'the 404 endpoint list names the server card');
  assert.ok(nf.json.endpoints.includes('/.well-known/mcp/server-card.json'), 'and its alias');
  const sm = await get(worker, env, '/sitemap.xml');
  assert.ok(sm.text.includes('<loc>https://app-price-board.example/.well-known/mcp.json</loc>'), 'sitemap lists the server card');
  const landing = await get(worker, env, '/');
  assert.ok(landing.text.includes('/.well-known/mcp.json'), 'the landing page names the server card');
  assert.ok(landing.text.includes('install page'), 'the landing page says /mcp is the install page');
});

// ── v19: MCP sessions — Mcp-Session-Id joins an initialize's client name to its tools/call rows ──

await test('v19: mcpSessionLabel accepts a safe id and rejects everything else; mcpIssueSessionId makes a fresh one', async () => {
  const { mcpSessionLabel, mcpIssueSessionId, mcpHasInitialize } = await import('../worker/mcp.js');
  assert.equal(mcpSessionLabel('s0123456789abcdef0123456789abcdef'), 's0123456789abcdef0123456789abcdef');
  assert.equal(mcpSessionLabel('  abc.DEF-1_2  '), 'abc.DEF-1_2', 'trimmed');
  assert.equal(mcpSessionLabel(''), '');
  assert.equal(mcpSessionLabel(null), '');
  assert.equal(mcpSessionLabel(undefined), '');
  assert.equal(mcpSessionLabel(42), '');
  assert.equal(mcpSessionLabel('has space'), '', 'a space is refused');
  assert.equal(mcpSessionLabel('bad;chars'), '', 'punctuation is refused');
  assert.equal(mcpSessionLabel('a'.repeat(65)), '', 'over 64 characters is refused');
  assert.equal(mcpSessionLabel('a'.repeat(64)).length, 64, '64 is the limit and it is allowed');
  const a = mcpIssueSessionId();
  const b = mcpIssueSessionId();
  assert.ok(/^s[0-9a-f]{32}$/.test(a), `issued id is s + 32 hex: ${a}`);
  assert.notEqual(a, b, 'two issued ids differ');
  assert.ok(mcpHasInitialize({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  assert.ok(mcpHasInitialize([{ jsonrpc: '2.0', id: 1, method: 'tools/call' }, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }]), 'initialize inside a batch counts');
  assert.ok(!mcpHasInitialize({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem' } }));
  assert.ok(!mcpHasInitialize('{not json'), 'a malformed body never throws and is not an initialize');
  assert.ok(!mcpHasInitialize({ method: 'initialize' }), 'a message without jsonrpc 2.0 is not an initialize');
});

await test('v19: initialize issues an Mcp-Session-Id, remembers clientInfo.name, and a tools/call with that header is attributed to it', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const init = await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude Code', version: '2' } } });
  assert.equal(init.res.status, 200);
  const sid = init.res.headers.get('mcp-session-id');
  assert.ok(sid && /^s[0-9a-f]{32}$/.test(sid), `the initialize answered with a fresh session id: ${sid}`);
  assert.equal(init.res.headers.get('access-control-expose-headers'), 'Mcp-Session-Id', 'a browser client can read the header');
  assert.ok((init.res.headers.get('access-control-allow-headers') ?? '').toLowerCase().includes('mcp-session-id'), 'CORS allows the header');
  // the client name is remembered for that session
  assert.equal(env.DB.sessions.get(sid)?.client, 'claude-code', 'clientInfo.name is stored, lowercased to a safe label');
  // the client sends the header back: its tools/call rows carry the client
  const call1 = await postH(worker, env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid });
  assert.equal(call1.res.status, 200);
  assert.equal(call1.res.headers.get('mcp-session-id'), sid, 'the id the client sent is echoed back');
  const call2 = await postH(worker, env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'price_index', arguments: {} } }, { 'mcp-session-id': sid });
  assert.equal(call2.res.status, 200);
  // a batch of two tools/call on the same session: both attributed, each counted once
  await postH(worker, env, [
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'diem', arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 1 } } },
  ], { 'mcp-session-id': sid });
  const toolRows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  const byKey = Object.fromEntries(toolRows.map((r) => [r.ua_class + '|' + r.path, r.hits]));
  assert.deepEqual(byKey, { 'claude-code|diem': 2, 'claude-code|price_index': 1, 'claude-code|cheapest_models': 1 }, 'every tools/call row is keyed by the session client');
  // the mcp_method / mcp_client rows are untouched by the session attribution
  assert.ok([...env.DB.reqLog.values()].some((r) => r.path_group === 'mcp_client' && r.path === 'claude-code' && r.hits === 1));
});

await test('v19: a tools/call with no session, an unknown session, or a garbage header is recorded as unattributed — never guessed', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  // no session header at all
  await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } });
  // a session id the server never issued
  await postH(worker, env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': 'sffffffffffffffffffffffffffffffff' });
  // a header the board refuses (spaces): ignored, still unattributed
  await postH(worker, env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'price_index', arguments: {} } }, { 'mcp-session-id': 'not a session id' });
  // a tools/call that also names a client in the body is NOT a client declaration: only initialize is
  await postH(worker, env, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'diem', arguments: {}, clientInfo: { name: 'made-up' } } });
  const toolRows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  assert.ok(toolRows.length >= 2);
  assert.ok(toolRows.every((r) => r.ua_class === 'unattributed'), `every sessionless call is unattributed: ${JSON.stringify(toolRows.map((r) => r.ua_class))}`);
  assert.deepEqual(env.DB.sessions.size, 0, 'no session was stored for a non-initialize');
  assert.ok(![...env.DB.reqLog.values()].some((r) => r.path_group === 'mcp_tool' && r.ua_class === 'made-up'), 'a clientInfo in a tools/call is never used as a client');
  // the response is untouched: still a normal tools/call result
  const ok = await postH(worker, env, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'diem', arguments: {} } });
  assert.equal(ok.res.status, 200);
  assert.ok(ok.json.result && Array.isArray(ok.json.result.content));
});

await test('v19: an initialize that sends a valid session id back keeps it (a reconnect stays the same session); a bad one gets a fresh id', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const first = await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Cursor', version: '1' } } });
  const sid = first.res.headers.get('mcp-session-id');
  // the same client reconnects, sending its id back but no clientInfo this time: it keeps its client
  const again = await postH(worker, env, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }, { 'mcp-session-id': sid });
  assert.equal(again.res.headers.get('mcp-session-id'), sid, 'the session the client sent back is kept, not replaced');
  assert.equal(env.DB.sessions.get(sid)?.client, 'cursor', 'the client remembered for the session survives an initialize that names none');
  // a second client with its own id gets its own session
  const other = await postH(worker, env, { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-remote', version: '0.1' } } });
  const sid2 = other.res.headers.get('mcp-session-id');
  assert.notEqual(sid2, sid, 'a different client gets a different session id');
  assert.equal(env.DB.sessions.get(sid2)?.client, 'mcp-remote');
  // a garbage id on an initialize is ignored and a fresh one is issued
  const bad = await postH(worker, env, { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Windsurf', version: '1' } } }, { 'mcp-session-id': 'bad id!' });
  const sid3 = bad.res.headers.get('mcp-session-id');
  assert.ok(/^s[0-9a-f]{32}$/.test(sid3), 'a refused header is replaced with a fresh id');
  assert.notEqual(sid3, 'bad id!');
  // two sessions now attribute their own calls separately
  await postH(worker, env, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid });
  await postH(worker, env, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid2 });
  const rows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.ua_class, r.hits])), { cursor: 1, 'mcp-remote': 1 }, 'each session attributes its own tools/call');
});

await test('v19: a 202 notification answers with the session id too; a session write that fails never changes a response', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const init = await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'note-client', version: '1' } } });
  const sid = init.res.headers.get('mcp-session-id');
  const note = await postH(worker, env, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sid });
  assert.equal(note.res.status, 202);
  assert.equal(note.text, '', 'no body');
  assert.equal(note.res.headers.get('mcp-session-id'), sid, 'the session id is echoed on a 202 as well');
  // the session write failing: the initialize still answers 200 with a session id, and the next
  // tools/call is unattributed (the lookup finds nothing) — never a crash, never a guess
  const envFail = { DB: fakeD1({ sessionWriteFails: true }) };
  const w2 = await freshWorker();
  const init2 = await postH(w2, envFail, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'failing-store', version: '1' } } });
  assert.equal(init2.res.status, 200, 'a failed session write leaves the initialize 200');
  assert.ok(init2.json.result?.serverInfo, 'the initialize result is intact');
  const sid2 = init2.res.headers.get('mcp-session-id');
  assert.ok(sid2, 'the id is still issued');
  // a fresh worker isolate (empty session cache) reads the store and finds nothing
  const w3 = await freshWorker();
  const call = await postH(w3, envFail, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid2 });
  assert.equal(call.res.status, 200);
  assert.ok(call.json.result?.content, 'the tools/call result is intact');
  const rows = [...envFail.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  assert.ok(rows.length >= 1 && rows.every((r) => r.ua_class === 'unattributed'), 'a session that was never stored is unattributed, never guessed');
});

await test('v19: GET /mcp describes the session header, and the install page explains it', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const j = await get(worker, env, '/mcp', { accept: 'application/json' });
  assert.equal(j.res.status, 200);
  assert.equal(j.json.session.header, 'Mcp-Session-Id');
  assert.equal(j.json.session.issued_on, 'initialize');
  assert.ok(String(j.json.session.note).includes('by_client'), 'the description names the /api/usage field');
  assert.ok(String(j.json.session.note).toLowerCase().includes('unattributed'), 'and says what a missing session is');
  const h = await get(worker, env, '/mcp', { accept: 'text/html' });
  assert.ok(h.text.includes('Mcp-Session-Id'), 'the install page names the header');
  assert.ok(h.text.includes('by_client'), 'the install page names the usage field');
  assert.ok(h.text.includes('unattributed'), 'the install page says what a missing session is');
  // the raw curl tools/call example carries the header
  assert.ok(h.text.includes('Mcp-Session-Id: &lt;the id the initialize answered with&gt;'), 'the curl example sends the session header');
  for (const tag of ['div', 'p', 'h1', 'h2', 'pre', 'footer', 'a']) {
    const open = (h.text.match(new RegExp('<' + tag + '[ >]', 'g')) || []).length;
    const close = (h.text.match(new RegExp('</' + tag + '>', 'g')) || []).length;
    assert.equal(open, close, `install page ${tag} tags still balance`);
  }
});

await test('v19: the server card and the manifest stay as they were (the session header is optional, nothing to declare)', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const c = await get(worker, env, '/.well-known/mcp.json');
  assert.equal(c.res.status, 200);
  assert.equal(c.json.auth.type, 'none', 'still keyless: a session id is a label, not a key');
  assert.equal(c.json.read_only, true);
  assert.ok(!/api[_-]?key/i.test(JSON.stringify(c.json)));
});

// ── v19 fixes found by the local end-to-end session simulation (test/mcp-session-sim.mjs) ──────

await test('v19 fix: a transient mcp_sessions create failure is retried — the isolate is not written off', async () => {
  stubFetch();
  const worker = await freshWorker();
  // the first create-table fails once (D1 was briefly unavailable), then succeeds
  const env = { DB: fakeD1({ sessionDdlFails: 1 }) };
  const init = (name, id) => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } } });
  const a = await postH(worker, env, init('first-client', 1));
  const sidA = a.res.headers.get('mcp-session-id');
  assert.equal(a.res.status, 200, 'the initialize still answers 200 with an id when the create fails');
  assert.ok(sidA, 'an id is issued');
  assert.equal(env.DB.sessions.size, 0, 'this first session could not be stored (the table did not exist yet)');
  // the next initialize in the SAME isolate retries the create and stores its session
  const b = await postH(worker, env, init('second-client', 2));
  const sidB = b.res.headers.get('mcp-session-id');
  assert.ok(sidB && sidB !== sidA, 'a second session gets its own id');
  assert.equal(env.DB.sessions.size, 1, 'the retry created the table and stored the second session');
  await postH(worker, env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sidB });
  const rows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.ua_class, r.hits])), { 'second-client': 1 }, 'the second session is attributed, not unattributed');
});

await test('v19 fix: a client that names itself "unattributed" never merges into the sessionless bucket', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const i = await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Unattributed', version: '1' } } });
  const sid = i.res.headers.get('mcp-session-id');
  await postH(worker, env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid });
  // and one genuinely sessionless call
  await postH(worker, env, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem', arguments: {} } });
  // the mcp_tool rows carry their client in ua_class: the two calls must land in two buckets
  const rows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.ua_class, r.hits])), { 'unattributed-named': 1, unattributed: 1 },
    'the sessionless call is the only one in the unattributed bucket; the self-named client gets its own label');
  // the mcp_client row records the safe label too, never the reserved word
  const clients = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_client').map((r) => r.path);
  assert.deepEqual(clients, ['unattributed-named'], 'the initialize client row is the safe label');
});

await test('v19 fix: an initialize makes its session row durable BEFORE it answers with the id', async () => {
  stubFetch();
  const worker = await freshWorker();
  // a D1 whose session write is slow: the response must wait for it (bounded), so a tools/call in
  // another isolate a moment later finds the session instead of recording it as unattributed
  const base = fakeD1();
  let writeFinished = false;
  const slow = {
    prepare(sql) {
      const st = base.prepare(sql);
      if (!/INSERT INTO mcp_sessions/.test(sql)) return st;
      return {
        bind: (...a) => {
          const b = st.bind(...a);
          return { run: async () => { await new Promise((r) => setTimeout(r, 40)); const out = await b.run(); writeFinished = true; return out; } };
        },
      };
    },
  };
  const env = { DB: slow };
  // NOTE: no postH here — it awaits ctx.waitUntil, which would hide the race. The check has to
  // happen the moment the response arrives, the way a real client sees it.
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'durable-client', version: '1' } } }),
  }), env, { waitUntil: (p) => { waits.push(p); } });
  const sid = res.headers.get('mcp-session-id');
  await res.text();
  assert.equal(res.status, 200);
  assert.equal(writeFinished, true, 'the session row was written BEFORE the initialize answered with the id');
  assert.ok(base.sessions.has(sid), 'the row is in the store when the client gets the id');
  await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
  // a fresh isolate (empty cache) can now attribute the very next tools/call from D1 alone
  const { default: worker2 } = await import(`../worker/index.js?iso=${Date.now()}`);
  await postH(worker2, env, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid });
  const rows = [...base.reqLog.values()].filter((r) => r.path_group === 'mcp_tool');
  assert.deepEqual(Object.fromEntries(rows.map((r) => [r.ua_class, r.hits])), { 'durable-client': 1 }, 'the first call after initialize is attributed, never unattributed');
});

await test('v20: price_changes carries the last_changed block (flat rows print unchanged since <day>)', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = new Date().toISOString().slice(0, 10);
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const dby = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const row = (k, s, v) => ({ k, s, v, o: null, a: null, x: null, f: 0 });
  const snapOf = (d, rows) => ({ day: d, fetched_at: `${d}T00:05:00.000Z`, rows });
  db.rows.set(dby, { day: dby, json: JSON.stringify(snapOf(dby, [row('flat', 'm-flat', [1, 2]), row('tchg', 'm-today', [5, 6])])), created_at: 'x' });
  db.rows.set(yday, { day: yday, json: JSON.stringify(snapOf(yday, [row('flat', 'm-flat', [1, 2]), row('tchg', 'm-today', [5, 6])])), created_at: 'x' });
  db.rows.set(today, { day: today, json: JSON.stringify(snapOf(today, [row('flat', 'm-flat', [1, 2]), row('tchg', 'm-today', [5.5, 6])])), created_at: 'x' });
  const { result, payload } = await callTool(worker, env, 'price_changes', {});
  assert.equal(result.isError, undefined);
  const lc = payload.last_changed;
  assert.ok(lc, 'last_changed rides on the MCP tool result');
  assert.equal(lc.day, today);
  assert.ok(lc.rule.includes('unchanged since'));
  assert.deepEqual(lc.counts, { rows: 2, changed_today: 1, flat: 1, no_history: 0, oldest_unchanged_since: dby });
  assert.equal(lc.rows_total, 2);
  assert.equal(lc.rows_truncated, false);
  assert.equal(lc.rows[0].slug, 'm-flat', 'the stalest flat row is first');
  assert.equal(lc.rows[0].last_changed, dby);
  assert.equal(lc.rows[0].unchanged_since, dby);
  assert.equal(lc.rows[0].days_flat, 2);
  assert.equal(lc.rows[0].history_days, 3);
  assert.equal(lc.rows[1].slug, 'm-today');
  assert.equal(lc.rows[1].last_changed, today);
  assert.equal(lc.rows[1].unchanged_since, null);
  // each change row moved today, so it carries last_changed = today and no unchanged_since
  for (const c of payload.changes) {
    assert.equal(c.last_changed, today, `${c.slug} last_changed is the day shown`);
    assert.equal(c.unchanged_since, null);
    assert.equal(c.days_flat, 0);
  }
  // the tool description states the rule, and the excerpt shows the block without the whole row list
  const list = await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const tool = (list.json?.result?.tools ?? []).find((t) => t.name === 'price_changes');
  assert.ok(/unchanged_since/.test(tool.description) && /last_changed/.test(tool.description), 'the description states the last-changed rule');
  const { exampleExcerpt } = await import('../worker/mcp.js');
  const ex = exampleExcerpt('price_changes', payload);
  assert.ok(ex.last_changed, 'the excerpt keeps the last_changed block');
  assert.ok(ex.last_changed.rows.length <= 3, 'the excerpt caps the row list');
  assert.equal(ex.last_changed.counts.flat, 1);
});

await test('v21: get_model_price and cheapest_models carry spot_note — the shared definition of a `spot: true` flag', async () => {
  // get_model_price returns a model whose cheapest_including_spot / cheapest can be flagged
  // `spot: true`; cheapest_models ranks rows with `spot: true|false`. Both results carry the same
  // one-sentence definition the brief and price_changes carry, and so do their tool descriptions.
  stubFetch();
  const { SPOT_NOTE } = await import('../worker/lib.js');
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const g = await callTool(worker, env, 'get_model_price', { model: 'gemini-4-carbon' });
  assert.equal(g.result.isError, undefined);
  assert.equal(g.payload.spot_note, SPOT_NOTE, 'get_model_price carries spot_note');
  assert.ok(typeof g.payload.model.cheapest_including_spot.spot === 'boolean', 'the spot flag it defines is still a boolean');
  const c = await callTool(worker, env, 'cheapest_models', { n: 3 });
  assert.equal(c.result.isError, undefined);
  assert.equal(c.payload.spot_note, SPOT_NOTE, 'cheapest_models carries spot_note');
  assert.ok(Array.isArray(c.payload.models) && c.payload.models.length >= 1);
  for (const m of c.payload.models) assert.equal(typeof m.spot, 'boolean', 'every ranked model carries spot: true|false');
  const list = await postH(worker, env, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const tools = list.json?.result?.tools ?? [];
  for (const name of ['get_model_price', 'cheapest_models']) {
    const t = tools.find((x) => x.name === name);
    assert.ok(/spot_note/.test(t.description), `${name} description names spot_note`);
    assert.ok(/varies per offer/.test(t.description) && /not a posted list price/.test(t.description), `${name} description states the definition`);
  }
});

console.log(`\n${passed} mcp tests passed${process.exitCode ? ' (with failures)' : ''}`);
