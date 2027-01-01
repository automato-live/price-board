// test/verify-fixtures.mjs — the shared stubs for worker/index.js: the upstream payloads (Venice,
// OpenRouter, AntSeed, Surplus, Base RPC), the in-memory D1 (fakeD1) and the global-fetch stub
// (stubFetch). Imported by test/worker.test.mjs (the assertions) and test/verify-routes.mjs (the
// v17 deploy check that calls every route and prints one line each). No network, no secrets.

export const VENICE = {
  data: [
    { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 }, cache_input: { usd: 0.25 } } } },
    { id: 'z-ai-glm-5-3', type: 'text', model_spec: { name: 'GLM 5.3', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
    { id: 'openai-gpt-6-astra', type: 'text', model_spec: { name: 'GPT-6 Astra', pricing: { input: { usd: 10 }, output: { usd: 50 } } } },
    { id: 'venice-uncensored-1-2', type: 'text', model_spec: { name: 'Venice Uncensored', pricing: { input: { usd: 0.5 }, output: { usd: 2 } } } },
    { id: 'image-only', type: 'image', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 1 } } } },
  ],
};
export const OPENROUTER = {
  data: [
    { id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
    { id: 'z-ai/glm-5.3', name: 'Z.AI: GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
    { id: 'openai/gpt-6-astra', name: 'OpenAI: GPT-6 Astra', pricing: { prompt: '0.00001', completion: '0.00005' } },
    { id: 'z-ai/glm-5.3:free', name: 'Z.AI: GLM 5.3 (free)', pricing: { prompt: '0', completion: '0' } },
  ],
};
export const ANTSEED_PRICES = {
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
export const SURPLUS_PRICES = {
  models: [
    { model: 'gemini-4-carbon', displayName: 'Google: Gemini 4 Carbon', modelProvider: 'Google', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'gemini-4-carbon', pricing: { input: 5, output: 25, cacheRead: 0.25 } }] },
    { model: 'openai-gpt-oss-120b', displayName: 'OpenAI: GPT-OSS 120B', modelProvider: 'OpenAI', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'openai-gpt-oss-120b', pricing: { input: 0.1, output: 0.5 } }] },
    { model: 'z-ai-glm-5.3', displayName: 'Z.AI: GLM 5.3', modelProvider: 'Z.AI', providers: [
      { provider: 'openrouter', providerName: 'OpenRouter', providerModelId: 'z-ai/glm-5.3', pricing: { input: 1.75, output: 5.5 } },
      { provider: 'venice', providerName: 'Venice AI', providerModelId: 'z-ai-glm-5-3', pricing: { input: 1.75, output: 5.5 } },
    ] },
  ],
};
export const SURPLUS_MARKETS = {
  markets: [
    { model: 'openai-gpt-oss-120b', best_trusted_input_per_1m: 70000, best_trusted_output_per_1m: 300000, best_input_per_1m: 70000, best_output_per_1m: 300000, direct_input_per_1m: 700000, direct_output_per_1m: 3000000, best_live_discount_pct: 99.9, median_live_discount_pct: 85, num_sellers: 98, healthy_seller_count: 337 },
    { model: 'gemini-4-carbon', best_trusted_input_per_1m: 4000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: null, median_live_discount_pct: null, num_sellers: 12, healthy_seller_count: 9 },
  ],
};
// DeepInfra public model list (https://api.deepinfra.com/models/list): a JSON array, prices in CENTS
// per token (USD per 1M = cents x 10000). The real shape: one valid text-generation row, a private:1
// row (not in the public price list), an embeddings row, a row whose output price is null, and a
// deprecated/replaced row (still public and priced: it is kept, the replaced_by field is not a reason
// to drop a listed price).
export const DEEPINFRA = [
  { model_name: 'Qwen/Qwen3-Coder-30B-A3B-Instruct', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 7e-6, cents_per_output_token: 0.000026, rate_per_input_token_cached: null }, max_tokens: 262144, private: 0 },
  { model_name: 'meta-llama/Llama-4-Secret-Private', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.0001, cents_per_output_token: 0.0002, rate_per_input_token_cached: null }, max_tokens: 8192, private: 1 },
  { model_name: 'BAAI/bge-base-en-v1.5', type: 'embeddings', tags: ['embeddings'], pricing: { type: 'tokens', cents_per_input_token: 0.00005, cents_per_output_token: 0 }, max_tokens: 512, private: 0 },
  { model_name: 'Qwen/Qwen3-Null-Out', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.0000834, cents_per_output_token: null, rate_per_input_token_cached: null }, max_tokens: 32768, private: 0 },
  { model_name: 'Qwen/Qwen2.5-7B-Instruct', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.00005, cents_per_output_token: 0.0001, rate_per_input_token_cached: 0.2 }, max_tokens: 32768, private: 0, deprecated: 1763168602, replaced_by: 'Qwen/Qwen3-30B-A3B' },
  { model_name: 'black-forest-labs/FLUX-1-schnell', type: 'image-generation', tags: ['image'], pricing: { type: 'image', cents_per_input_token: 0.01, cents_per_output_token: 0 }, private: 0 },
  // a model the other venues also list, so the cross-venue match + cheapest can be checked
  // rate_per_input_token_cached is a RATE MULTIPLIER on the input price: 0.2 on a $4 input = $0.8 cached
  { model_name: 'google/gemini-4-carbon', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.0004, cents_per_output_token: 0.002, rate_per_input_token_cached: 0.2 }, max_tokens: 1000000, private: 0 },
];
export const ANTSEED_SUMMARY = {
  data: {
    active_users: { sellers: 108 },
    windows: {
      '24h': { buyers: 444, sellers: 86, settles: 17877, settled_usd: '12323.80' },
      '7d': { settled_usd: '156701.72' },
      '30d': { settled_usd: '419627.01' },
    },
    lifetime: { settles: 1327158 },
    paid_usage_24h: { requests: 869863, tokens: 74881081813, models: 2 },
    run_rate: { week_over_week_pct: 29.1 },
  },
  meta: { as_of_ts: 1798435507 },
};
// v46: antseedstats.com /api/v1/models?sort=revenue&period=24h&limit=200 — per-model cleared volume.
// usage_period is the 24h rolling window for that model; settled_usd arrives as a string.
export const ANTSEED_MODELS = {
  data: {
    total: 1430,
    top_today: {
      sales: [{ model: 'openai-gpt-6-astra', display: 'GPT-6 Astra', settled_micro: 3404810161, settled_usd: '3404.81', buyers: 109 }],
      free: [{ model: 'deepseek-v4-1-flash', display: 'DeepSeek V4.1 Flash', free_tokens: 4579078146, buyers: 268 }],
    },
    models: [
      { model: 'openai-gpt-6-astra', display: 'GPT-6 Astra', custom: false, sellers: 61, min_input_usd_per_m: 0.04, max_input_usd_per_m: 21.98, min_output_usd_per_m: 0.2, max_output_usd_per_m: 82.42, usage: { settled_usd: '101098.60', tokens: 33990381610, requests: 1197788, buyers: 687, sellers: 90 }, usage_all: { settled_usd: '153693.73' }, usage_period: { settled_micro: 3404810161, settled_usd: '3404.81', tokens: 2264712084, buyers: 109 } },
      { model: 'z-ai-glm-5-3', display: 'GLM 5.3', custom: false, sellers: 57, min_input_usd_per_m: 0.02795, max_input_usd_per_m: 2.96484, min_output_usd_per_m: 0.0845, max_output_usd_per_m: 9.318069, usage_period: { settled_micro: 1960903825, settled_usd: '1960.90', tokens: 5782516093, buyers: 37 } },
      { model: 'gpt-6-astra', display: 'GPT-6 Astra (prefix id)', custom: false, sellers: 4, min_input_usd_per_m: 0.06, max_input_usd_per_m: 3, min_output_usd_per_m: 0.3, max_output_usd_per_m: 9, usage_period: { settled_micro: 1000000, settled_usd: '1.00', tokens: 500, buyers: 1 } },
      { model: 'mystery-model-x', display: 'Mystery Model X', custom: false, sellers: 2, min_input_usd_per_m: 0.5, max_input_usd_per_m: 1, min_output_usd_per_m: null, max_output_usd_per_m: null, usage_period: { settled_micro: 0, settled_usd: '0.00', tokens: 0, buyers: 0 } },
    ],
  },
  meta: { as_of_block: 78083946, as_of_ts: 1798807206, generated_at: 1798807963, sources: { usage: 'chain' } },
};
export const ANTSEED_SELLERS = {
  data: { total: 375, sellers: [
    { address: '0x983e9de990b9ac8d36d373db5d0b49a4d7f7d826', name: 'GesundAI', revenue_usd: '227781.38', revenue_24h_usd: '6703.33', revenue_7d_usd: '87972.57', revenue_30d_usd: '193599.83', models: 7, settles: 238262, requests: 4397510, reputation: 100, organic: true, wash_registry: false, verified: true, live: true },
    { address: '0xfc36cdd13d21335bc8e10eed79583754d2e48842', name: 'Inspectant', revenue_usd: '64439.91', revenue_24h_usd: '2328.50', revenue_7d_usd: '21460.07', revenue_30d_usd: '49295.44', models: 47, settles: 75435, requests: 2426197, reputation: 87.9, organic: false, wash_registry: false, verified: true, live: true },
  ] },
  meta: { as_of_ts: 1798443910, as_of_block: 78118000, generated_at: 1798443912, indexer_lag_blocks: 5, sources: { figures: 'chain' } },
};
export const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
export const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

// in-memory D1 with just the statements the worker runs (snapshots, price_index, diem_last).
// The price_index table is column-aware like real D1: a statement that names a column the table
// does not have throws "no such column: <col>" (so the v7 spot-column migration is exercised),
// ALTER TABLE ADD COLUMN adds a column (or fails when the fake is told it cannot alter), and a
// SELECT returns the named columns only, with null for a column a stored row never set.
export const IDX_V6_COLS = ['day', 'median_gap_pct', 'avg_gap_pct', 'matched', 'free_rows', 'source_wins', 'cheapest_blend_usd', 'median_cheapest_usd', 'diem_staked', 'total_models', 'created_at', 'updated_at'];
export const IDX_SPOT_COLS = ['spot_ok', 'surplus_markets', 'surplus_spot_matched'];
export const IDX_COLS = [...IDX_V6_COLS, ...IDX_SPOT_COLS];
export function fakeD1(opts = {}) {
  const rows = new Map();
  const index = new Map();
  let diemLast = null;
  let surplusLast = null;
  const cronRuns = []; // v8: the scheduled job's rows
  const reqLog = new Map(); // v12: (day|path_group|path|referer_host|ua_class) -> hits
  const sessions = new Map(); // v19: session_id -> { day, client } (an initialize's clientInfo.name)
  const mcpCalls = []; // v22: one row per tools/call with its arg/result entity tokens
  let mcpCallsReady = false;
  const dailyChanges = new Map(); // v13: day -> { day, changes, models, rose, cut, against_day }
  const clearedCache = new Map(); // v46.1: bucket -> { bucket, read_at, cached_at, payload } (antseed_cleared_cache)
  const clearedOnchainCache = new Map(); // v46.4: the same shape for antseed_cleared_onchain_cache
  const cacheTable = (name) => (name === 'antseed_cleared_onchain_cache' ? clearedOnchainCache : clearedCache);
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
        if (/^SELECT client FROM mcp_sessions WHERE session_id = \?$/.test(sql)) {
          return sessions.has(args[0]) ? { client: sessions.get(args[0]).client } : null;
        }
        // v46.1/v46.4: the AntSeed cleared read caches (one row per 10-minute bucket)
        {
          const m = /^SELECT payload, read_at, cached_at FROM (antseed_cleared_(?:onchain_)?cache) WHERE bucket = \?$/.exec(sql);
          if (m) {
            const r = cacheTable(m[1]).get(args[0]);
            return r ? { payload: r.payload, read_at: r.read_at, cached_at: r.cached_at } : null;
          }
          const last = /^SELECT payload, read_at, cached_at, bucket FROM (antseed_cleared_(?:onchain_)?cache) ORDER BY bucket DESC LIMIT 1$/.exec(sql);
          if (last) {
            const keys = [...cacheTable(last[1]).keys()].sort((a, b) => b - a);
            const r = keys.length ? cacheTable(last[1]).get(keys[0]) : null;
            return r ? { payload: r.payload, read_at: r.read_at, cached_at: r.cached_at, bucket: r.bucket } : null;
          }
        }
        return null;
      },
      async all() {
        // v22: the per-call entity rows and the session ids (conversation vs list in /api/usage)
        if (/^SELECT id, day, ts, session_id, client, tool, arg_entities, result_entities, result_ok FROM mcp_calls/.test(sql)) {
          const [from, to] = args;
          return { results: mcpCalls.filter((r) => r.day >= from && r.day <= to).sort((a, b) => a.id - b.id).slice(0, 5000) };
        }
        if (/^SELECT session_id, day, client FROM mcp_sessions WHERE day >= \? AND day <= \?/.test(sql)) {
          const [from, to] = args;
          return { results: [...sessions.entries()].filter(([, v]) => v.day >= from && v.day <= to).map(([session_id, v]) => ({ session_id, day: v.day, client: v.client })) };
        }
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
        // v47: the same per-tool count for one UTC day (what /api/usage runs for today)
        if (/SELECT path AS tool, SUM\(hits\) AS hits FROM request_log WHERE path_group = 'mcp_tool' AND day = \? GROUP BY path/.test(sql)) {
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day !== args[0] || r.path_group !== 'mcp_tool') continue;
            g.set(r.path, (g.get(r.path) ?? 0) + r.hits);
          }
          return { results: [...g.entries()].map(([tool, hits]) => ({ tool, hits })).sort((a, b) => b.hits - a.hits) };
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
        // v19: per-client attribution — the mcp_tool rows grouped by ua_class (the client label) and path
        if (/SELECT ua_class AS client, path AS tool, SUM\(hits\) AS hits, MAX\(day\) AS last_day FROM request_log WHERE path_group = 'mcp_tool'/.test(sql)) {
          const [from, to] = args;
          const g = new Map();
          for (const r of reqLog.values()) {
            if (r.day < from || r.day > to || r.path_group !== 'mcp_tool') continue;
            const client = r.ua_class || 'unattributed';
            const k = client + '|' + r.path;
            const cur = g.get(k) ?? { client, tool: r.path, hits: 0, last_day: null };
            cur.hits += r.hits;
            if (!cur.last_day || r.day > cur.last_day) cur.last_day = r.day;
            g.set(k, cur);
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
        if (/CREATE TABLE IF NOT EXISTS mcp_sessions/.test(sql)) return { success: true };
        // v46.1/v46.4: the AntSeed cleared read caches
        if (/CREATE TABLE IF NOT EXISTS antseed_cleared_(?:onchain_)?cache/.test(sql)) {
          if (opts.clearedCacheFails) sqlError('antseed_cleared_cache write failed');
          return { success: true };
        }
        {
          const ins = /^INSERT OR REPLACE INTO (antseed_cleared_(?:onchain_)?cache) \(bucket, read_at, cached_at, payload\) VALUES \(\?, \?, \?, \?\)$/.exec(sql);
          if (ins) {
            if (opts.clearedCacheFails) sqlError('antseed_cleared_cache write failed');
            cacheTable(ins[1]).set(args[0], { bucket: args[0], read_at: args[1], cached_at: args[2], payload: args[3] });
            return { success: true };
          }
          const del = /^DELETE FROM (antseed_cleared_(?:onchain_)?cache) WHERE bucket < \?$/.exec(sql);
          if (del) {
            const tbl = cacheTable(del[1]);
            for (const k of [...tbl.keys()]) if (k < args[0]) tbl.delete(k);
            return { success: true };
          }
        }
        if (/CREATE TABLE IF NOT EXISTS mcp_calls/.test(sql)) { mcpCallsReady = true; return { success: true }; }
        if (/CREATE INDEX IF NOT EXISTS mcp_calls_session/.test(sql)) return { success: true };
        if (/INSERT INTO mcp_calls \(day, ts, session_id, client, tool, arg_entities, result_entities, result_ok\) VALUES/.test(sql)) {
          if (!mcpCallsReady) sqlError('no such table: mcp_calls');
          const [day, ts, session_id, client, tool, arg_entities, result_entities, result_ok] = args;
          mcpCalls.push({ id: mcpCalls.length + 1, day, ts, session_id, client, tool, arg_entities, result_entities, result_ok });
          return { success: true };
        }
        if (/INSERT INTO mcp_sessions \(session_id, day, client, created_at, updated_at\) VALUES/.test(sql)) {
          const [session_id, day, client] = args;
          sessions.set(session_id, { day, client });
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
    rows, index, writes, alters, indexCols, cronRuns, reqLog, sessions, mcpCalls, dailyChanges, clearedCache, clearedOnchainCache, prepare: stmt,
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

export function stubFetch(opts = {}) {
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
    if (u.startsWith('https://antseedstats.com/api/v1/models')) {
      if (opts.antseedFail || opts.antseedModelsFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.antseedModels ?? ANTSEED_MODELS), { status: 200 });
    }
    if (u.startsWith('https://api.deepinfra.com/models/list')) {
      if (opts.deepinfraFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(opts.deepinfra ?? DEEPINFRA), { status: 200, headers: { 'content-type': 'application/json' } });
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
