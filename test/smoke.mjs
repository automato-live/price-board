// node test/smoke.mjs — boots worker/index.js against stubbed upstreams + an in-memory D1 and
// checks every route answers 200 and that the v2 done-when markers are actually in the bodies.
// Not a unit test: a local end-to-end run of the routes a user or agent hits.

import assert from 'node:assert/strict';

const VENICE = { data: [
  { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 }, cache_input: { usd: 0.25 } } } },
  { id: 'z-ai-glm-5-3', type: 'text', model_spec: { name: 'GLM 5.3', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
] };
const OPENROUTER = { data: [
  { id: 'google/gemini-4-carbon', name: 'Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
  { id: 'z-ai/glm-5.3', name: 'GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
  { id: 'x/free-giveaway-model:free', name: 'Free Giveaway', pricing: { prompt: '0', completion: '0' } },
] };
const ANTSEED = { data: { total: 2, listings: [
  { model: 'gemini-4-carbon', seller: 'HallPass', seller_name: 'HallPass', input_usd_per_m: 0.8, output_usd_per_m: 1.99, trusted: true, live: true },
  { model: 'free-giveaway-model', seller: 'FreeCo', seller_name: 'FreeCo', input_usd_per_m: 0, output_usd_per_m: 0, trusted: true, live: true, free: true },
] }, meta: { as_of_block: 1 } };
const ANTSEED_SUMMARY = { data: { active_users: { sellers: 108, buyers: 5000, total: 8000, diem_stakers: 77 }, windows: { '24h': { buyers: 444, sellers: 86, settles: 17877, settled_usd: '12323.80' }, '7d': { settled_usd: '156701.72', sellers: 127, buyers: 786 }, '30d': { settled_usd: '419627.01' } }, lifetime: { settles: 1327158, settled_usd: '869493.03', buyers: 2742, sellers: 375 }, paid_usage_24h: { requests: 869863, tokens: 74881081813, models: 331 }, savings_vs_openrouter: { saved_usd: '468197.94' }, run_rate: { week_over_week_pct: 29.1 } }, meta: { as_of_ts: 1798435507, as_of_block: 76267467 } };
const ANTSEED_SELLERS = { data: { total: 375, sellers: [
  { name: 'GesundAI', revenue_usd: '227781.38', revenue_24h_usd: '6703.33', revenue_7d_usd: '87972.57', revenue_30d_usd: '193599.83', models: 7, settles: 238262, reputation: 100, organic: true, verified: true, live: true },
  { name: 'Inspectant', revenue_usd: '64439.91', revenue_24h_usd: '2328.50', revenue_7d_usd: '21460.07', revenue_30d_usd: '49295.44', models: 47, settles: 75435, reputation: 87.9, organic: false, verified: true, live: true },
  { name: 'Banter', revenue_usd: '26304.69', revenue_24h_usd: '511.74', revenue_7d_usd: '2601.17', revenue_30d_usd: '19210.78', models: 50, settles: 33217, reputation: 72, organic: true, verified: true, live: true },
] }, meta: { as_of_ts: 1798443910 } };
const SURPLUS_PRICES = { models: [
  { model: 'gemini-4-carbon', displayName: 'Google: Gemini 4 Carbon', modelProvider: 'Google', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'gemini-4-carbon', pricing: { input: 5, output: 25 } }] },
  { model: 'z-ai-glm-5.3', displayName: 'Z.AI: GLM 5.3', modelProvider: 'Z.AI', providers: [
    { provider: 'openrouter', providerName: 'OpenRouter', providerModelId: 'z-ai/glm-5.3', pricing: { input: 1.75, output: 5.5 } },
    { provider: 'venice', providerName: 'Venice AI', providerModelId: 'z-ai-glm-5-3', pricing: { input: 1.75, output: 5.5 } },
  ] },
] };
const SURPLUS_MARKETS = { markets: [
  { model: 'gemini-4-carbon', best_trusted_input_per_1m: 4000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: 12, median_live_discount_pct: 5, num_sellers: 12, healthy_seller_count: 9 },
] };
const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

const IDX_V6_COLS = ['day', 'median_gap_pct', 'avg_gap_pct', 'matched', 'free_rows', 'source_wins', 'cheapest_blend_usd', 'median_cheapest_usd', 'diem_staked', 'total_models', 'created_at', 'updated_at'];
const IDX_SPOT_COLS = ['spot_ok', 'surplus_markets', 'surplus_spot_matched'];
const IDX_COLS = [...IDX_V6_COLS, ...IDX_SPOT_COLS];
// column-aware in-memory D1 (like real D1: an unknown column throws, ALTER TABLE adds one)
function fakeD1(opts = {}) {
  const rows = new Map();
  const index = new Map();
  let diemLast = null;
  let surplusLast = null;
  const cronRuns = []; // v8: the scheduled job's rows
  const reqLog = new Map(); // v12: request_log upserts
  const dailyChanges = new Map(); // v13: daily_changes rows
  const indexCols = new Set(opts.indexSchema === 'v6' ? IDX_V6_COLS : IDX_COLS);
  const sqlError = (msg) => { throw new Error(msg); };
  const listCols = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const checkCols = (cols) => { for (const c of cols) if (!indexCols.has(c)) sqlError(`no such column: ${c}`); };
  const project = (r, cols) => { const o = {}; for (const c of cols) o[c] = r[c] === undefined ? null : r[c]; return o; };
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
        if (/FROM daily_changes/.test(sql)) {
          const list = [...dailyChanges.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 90);
          return { results: list };
        }
        if (/^SELECT (.+) FROM price_index( ORDER BY day DESC LIMIT \?)?$/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          const limit = /LIMIT \?/.test(sql) ? (args[0] ?? 60) : null;
          const list = [...index.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, limit ?? undefined);
          return { results: list.map((r) => project(r, cols)) };
        }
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
        if (/INSERT OR IGNORE INTO snapshots/.test(sql)) { if (!rows.has(args[0])) rows.set(args[0], { day: args[0], json: args[1], created_at: args[2] }); }
        if (/INSERT OR REPLACE INTO diem_last/.test(sql)) diemLast = { supply: args[0], staked: args[1], share_pct: args[2], read_at: args[3] };
        if (/INSERT OR REPLACE INTO surplus_markets_last/.test(sql)) surplusLast = { json: args[0], markets: args[1], read_at: args[2] };
        if (/UPDATE snapshots SET json = \? WHERE day = \?/.test(sql)) { if (rows.has(args[1])) rows.get(args[1]).json = args[0]; }
        const addCol = /^ALTER TABLE price_index ADD COLUMN (\w+)/.exec(sql);
        if (addCol) { if (opts.alterFails) sqlError('table price_index cannot be altered'); indexCols.add(addCol[1]); return { success: true }; }
        if (/CREATE TABLE IF NOT EXISTS price_index/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS cron_runs/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS request_log/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS daily_changes/.test(sql)) return { success: true };
        if (/INSERT OR IGNORE INTO daily_changes/.test(sql)) {
          const [day, changes, models, rose, cut, against_day] = args;
          if (!dailyChanges.has(day)) dailyChanges.set(day, { day, changes, models, rose, cut, against_day });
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
          return { success: true };
        }
        const upd = /^UPDATE price_index SET (.+) WHERE day = \?$/.exec(sql);
        if (upd) {
          const setCols = upd[1].split(',').map((x) => x.trim().replace(/ = \?$/, ''));
          checkCols(setCols);
          const day = args[args.length - 1];
          const prev = index.get(day);
          if (prev) setCols.forEach((c, i) => { prev[c] = args[i]; });
          return { success: true };
        }
        return { success: true };
      },
    };
    return s;
  };
  return { rows, index, indexCols, cronRuns, reqLog, dailyChanges, prepare: stmt, async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }, get diemLast() { return diemLast; }, set diemLast(v) { diemLast = v; }, get surplusLast() { return surplusLast; }, set surplusLast(v) { surplusLast = v; } };
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
  if (u.startsWith('https://api.venice.ai/')) return j(VENICE);
  if (u.startsWith('https://openrouter.ai/')) return j(OPENROUTER);
  if (u.startsWith('https://antseedstats.com/api/v1/prices')) return j(ANTSEED);
  if (u.startsWith('https://antseedstats.com/api/v1/network/summary')) return j(ANTSEED_SUMMARY);
  if (u.startsWith('https://antseedstats.com/api/v1/sellers')) return j(ANTSEED_SELLERS);
  if (u.startsWith('https://api.surplusintelligence.ai/v1/prices')) return j(SURPLUS_PRICES);
  if (u.startsWith('https://api.surplusintelligence.ai/api/markets')) return j(SURPLUS_MARKETS);
  if (u.startsWith('https://mainnet.base.org') || u.includes('publicnode') || u.includes('llamarpc') || u.includes('merkle') || u.includes('drpc')) {
    const body = JSON.parse(init.body ?? '{}');
    return j({ jsonrpc: '2.0', id: 1, result: String(body?.params?.[0]?.data ?? '').startsWith('0x18160ddd') ? DIEM_SUPPLY_HEX : DIEM_STAKED_HEX });
  }
  return new Response('down', { status: 503 });
};

const worker = (await import(`../worker/index.js?smoke=1`)).default;
const db = fakeD1();
const env = { DB: db };

const call = async (path) => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + path), env, {});
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { res, text, body };
};

const routes = [
  '/', '/api/prices', '/api/board', '/api/model?slug=gemini-4-carbon', '/api/changes', '/api/alerts',
  '/api/cheapest', '/api/history?slug=gemini-4-carbon', '/api/history?model=gemini-4-carbon&days=30', '/history?model=gemini-4-carbon', '/api/watchlist?slugs=gemini-4-carbon,z-ai-glm-5-3',
  '/api/diem', '/api/antseed', '/api/surplus', '/api/health', '/api/prices.csv', '/llms.txt', '/feed.xml',
  '/m/gemini-4-carbon', '/m/z-ai-glm-5-3',
  '/api/stats', '/api/gaps?n=5', '/api/sellers?n=5', '/cards',
  '/card/overview.svg', '/card/index.svg', '/card/brief.svg', '/card/gaps.svg', '/card/diem.svg', '/card/cheapest.svg',
  '/card/antseed.svg', '/card/surplus.svg', '/card/sources.svg', '/card/cache.svg', '/card/spread.svg',
  '/card/overview.png', '/card/index.png', '/card/brief.png', '/card/gaps.png', '/card/diem.png', '/card/cheapest.png',
  '/card/antseed.png', '/card/surplus.png', '/card/sources.png', '/card/cache.png',
  '/card/spread.png', '/card/spread.png?slug=gemini-4-carbon',
  '/card/model/gemini-4-carbon.png', '/card/model/gemini-4-carbon.svg',
  '/stats', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/badge/site.svg', '/badge/gemini-4-carbon.svg',
  '/api/movers', '/sitemap.xml', '/changes', '/changes?date=2020-01-01', '/calculator',
  '/chart/gap.svg', '/chart/changes.svg', '/chart/gap.svg?days=7&theme=dark', '/chart/changes.svg?days=90',
];
let fails = 0;
for (const r of routes) {
  const { res, text } = await call(r);
  const ok = res.status === 200 || (r === '/' && res.status === 404);
  if (!ok) fails++;
  console.log(`${res.status} ${ok ? 'ok ' : 'BAD'} ${r} (${text.length} bytes)`);
}

// v2 done-when markers
const diem = (await call('/api/diem')).body;
assert.ok(diem.diem.supply > 0 && diem.diem.staked > 0, 'DIEM staked shown');
assert.equal(diem.stale, false);
console.log(`DIEM: supply ${diem.diem.supply}, staked ${diem.diem.staked}, share ${diem.diem.share_pct}%, rpc ${diem.diem.rpc}, stale ${diem.stale}`);

const board = (await call('/api/board')).body;
assert.ok(board.free_rows.length >= 1, 'free rows separated');
assert.ok(board.free_rows.every((r) => r.free === true && r.cheapest === null), 'free rows carry no cheapest');
assert.ok(board.rows.some((r) => r.free === true), '/api/board flags free rows in rows');
assert.ok(board.rows.some((r) => r.surplus && r.surplus.reference), 'surplus column present');
const prices = (await call('/api/prices')).body;
assert.ok(prices.rows.every((r) => r.free !== true), '/api/prices rows are priced only');
assert.equal(prices.free_rows.length, board.free_rows.length, 'both routes list the same free rows');
assert.equal(prices.rows.length + prices.free_rows.length, board.rows.length, 'priced + free = all rows');
console.log(`rows: ${prices.rows.length} priced + ${prices.free_rows.length} free; cheapest #1: ${board.cheapest?.[0]?.slug} ${board.cheapest?.[0]?.source} ${board.cheapest?.[0]?.blend}`);

const mp = await call('/m/gemini-4-carbon');
assert.ok(mp.text.includes('<svg'), 'model page has an inline SVG chart');
assert.ok(mp.text.includes('<circle'), 'a single day still plots a point');
assert.ok(mp.text.includes('Venice') && mp.text.includes('OpenRouter') && mp.text.includes('Surplus'), 'model page shows every source');
assert.ok(mp.text.includes('watch'), 'model page has a watchlist toggle');
console.log('model page (1 day): svg chart with a point + every source + watchlist toggle');

// with a prior day stored, the chart draws a line and /api/changes has a diff
const today = new Date().toISOString().slice(0, 10);
const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
db.rows.set(yday, {
  day: yday,
  json: JSON.stringify({
    day: yday, fetched_at: yday + 'T05:00:00.000Z',
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [4.5, 25], o: [4, 20], a: null, x: null, f: 0 },
      { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: null, x: null, f: 0 },
    ],
    diem: { supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    antseed: { sellers: 100, settled_24h_usd: '11000.00', models: 1 },
  }),
  created_at: 'x',
});
const w3 = (await import(`../worker/index.js?smoke=3`)).default;
const mp2 = await w3.fetch(new Request('https://app-price-board.example/m/gemini-4-carbon'), env, {});
const mp2text = await mp2.text();
assert.ok(/<polyline[^>]+points="/.test(mp2text), 'multi-day chart draws a polyline');
assert.ok(mp2text.includes('Days stored'), 'model page lists stored days');
console.log('model page (2 days): polyline chart + days stored');
const alerts2 = await (await w3.fetch(new Request('https://app-price-board.example/api/alerts'), env, {})).json();
assert.equal(alerts2.against_day, yday, 'diffed against yesterday');
assert.ok(alerts2.alerts.some((a) => a.type === 'price' && a.slug === 'gemini-4-carbon'), 'a price alert for the venice move');
console.log(`alerts vs ${yday}: ${alerts2.count} (${alerts2.alerts.map((a) => a.type).join(', ')})`);
const feed2 = await (await w3.fetch(new Request('https://app-price-board.example/feed.xml'), env, {})).text();
assert.ok(feed2.includes('<entry>') && feed2.includes('/m/gemini-4-carbon'), 'Atom entries link to model pages');
console.log(`feed.xml entries vs ${yday}: ${(feed2.match(/<entry>/g) || []).length}`);

const feed = await call('/feed.xml');
assert.ok(feed.text.includes('<feed') && feed.text.includes('xmlns="http://www.w3.org/2005/Atom"'), 'Atom feed');
console.log(`feed.xml: ${feed.text.length} bytes, entries: ${(feed.text.match(/<entry>/g) || []).length}`);

const alerts = (await call('/api/alerts')).body;
assert.ok(Array.isArray(alerts.alerts));
console.log(`alerts: ${alerts.count} (against_day ${alerts.against_day})`);

const llms = await call('/llms.txt');
for (const ep of ['/api/prices', '/api/model?slug=', '/api/changes', '/api/alerts', '/api/watchlist?slugs=', '/api/diem', '/feed.xml', '/m/<slug>', '/api/prices.csv', '/llms.txt']) {
  assert.ok(llms.text.includes(ep), `llms.txt names ${ep}`);
}
console.log(`llms.txt: ${llms.text.length} bytes, names every endpoint`);

// stale DIEM: all RPCs fail after a good read -> last good with its timestamp, never 0
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (/base\.org|publicnode|llamarpc|merkle|drpc/.test(String(url))) return new Response('down', { status: 503 });
  return realFetch(url, init);
};
const worker2 = (await import(`../worker/index.js?smoke=2`)).default;
const stale = await worker2.fetch(new Request('https://app-price-board.example/api/diem?fresh=1'), env, {});
const staleBody = await stale.json();
assert.equal(staleBody.stale, true, 'stale DIEM flagged');
assert.ok(staleBody.read_at, 'last-good timestamp shown');
assert.ok(staleBody.diem.staked > 0, 'last good value, never 0');
console.log(`stale DIEM: stale=${staleBody.stale} read_at=${staleBody.read_at} staked=${staleBody.diem.staked}`);

// ── v3: on-chain inference stats + stat cards ──
const stats = (await call('/api/stats')).body;
assert.ok(stats.diem.trend.points >= 1, 'DIEM trend has a point');
assert.equal(stats.pricing.source_wins.total, 2, 'two matched priced rows');
assert.equal(stats.pricing.source_wins.antseed, 1, 'antseed is cheapest on one of them');
assert.equal(stats.pricing.biggest_gaps[0].slug, 'gemini-4-carbon');
assert.ok(stats.pricing.biggest_gaps[0].gap_pct > 80, 'carbon gap > 80%');
assert.equal(stats.antseed.sellers_total, 108);
assert.equal(stats.antseed.top_sellers[0].name, 'GesundAI');
assert.ok(stats.antseed.top_sellers[0].share_24h_pct > 50, 'top seller share of 24h settled');
assert.equal(stats.surplus.stats.markets, 1);
assert.equal(stats.surplus.stats.with_ask, 1);
assert.ok(Array.isArray(stats.cards) && stats.cards.includes('/card/gaps.svg'));
console.log(`stats: gaps #1 ${stats.pricing.biggest_gaps[0].slug} ${stats.pricing.biggest_gaps[0].gap_pct}% · source wins ${JSON.stringify(stats.pricing.source_wins.share_pct)} · top seller ${stats.antseed.top_sellers[0].name} ${stats.antseed.top_sellers[0].share_24h_pct}%`);

const sellers = (await call('/api/sellers')).body;
assert.equal(sellers.ok, true);
assert.equal(sellers.sellers_total, 108);
assert.equal(sellers.sellers[0].name, 'GesundAI');
assert.ok(sellers.sellers[0].share_24h_pct > 50);
console.log(`sellers: ${sellers.sellers.length} listed of ${sellers.sellers_read} read, #1 ${sellers.sellers[0].name} $${sellers.sellers[0].revenue_24h_usd}`);

const gapsRoute = (await call('/api/gaps?n=5')).body;
assert.equal(gapsRoute.rows[0].slug, 'gemini-4-carbon');
assert.ok(gapsRoute.median_gap_pct !== undefined);

const card = await call('/card/gaps.svg');
assert.ok(card.res.headers.get('content-type').includes('image/svg+xml'));
assert.ok(card.text.startsWith('<svg') && card.text.includes('</svg>'));
assert.ok(card.text.includes('Gemini 4 Carbon'), 'the gaps card names the model');
assert.ok(card.text.includes('%'), 'and shows the gap %');
const diemCard = await call('/card/diem.svg');
assert.ok(diemCard.text.includes('29,594.09') && diemCard.text.includes('78.51%'), 'diem card shows staked and share');
const ov = await call('/card/overview.svg');
assert.ok(ov.text.includes('$12,323.80'), 'overview card shows AntSeed 24h settled');
const cheapestCard = await call('/card/cheapest.svg');
assert.ok(cheapestCard.text.includes('Cheapest to run'), 'cheapest card prints');
assert.ok(!cheapestCard.text.includes('antseed'), 'v26: an AntSeed seller offer is never the rank key on the cheapest card');
assert.ok(cheapestCard.text.includes('openrouter') || cheapestCard.text.includes('venice'), 'v26: cheapest card prints a posted venue source');
const antCard = await call('/card/antseed.svg');
assert.ok(antCard.text.includes('GesundAI'), 'antseed card shows the top seller');
const cacheCard = await call('/card/cache.svg');
assert.ok(cacheCard.text.includes('Prompt-cache savings') && cacheCard.text.includes('95%'), 'cache card shows the median saved %');
assert.ok(cacheCard.text.includes('Gemini 4 Carbon'), 'cache card names the model');
assert.equal(stats.cache_savings.pairs, 2, 'gemini cache price on Venice and OpenRouter');
assert.equal(stats.cache_savings.median_saved_pct, 95);
const unknownCard = await call('/card/nope.svg');
assert.equal(unknownCard.res.status, 404);
assert.ok(Array.isArray(unknownCard.body.cards) && unknownCard.body.cards.length === 11, '404 lists the cards');
assert.ok(unknownCard.body.cards_png.includes('/card/gaps.png'), '404 lists the PNG cards');
console.log(`cards: gaps ${card.text.length}b, diem ${diemCard.text.length}b, overview ${ov.text.length}b, cheapest ${cheapestCard.text.length}b; unknown -> 404 with list`);

// v4: the same cards as PNG (pure-JS rasterizer + PNG encoder), and the spread card for one model
const zlibSmoke = await import('node:zlib');
const checkPng = async (path) => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + path), env, {});
  assert.equal(res.status, 200, path + ' answers 200');
  assert.equal(res.headers.get('content-type'), 'image/png', path + ' is image/png');
  assert.ok((res.headers.get('cache-control') ?? '').includes('max-age=600'), path + ' caches for 10 minutes');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', path + ' PNG signature');
  assert.equal(bytes.readUInt32BE(16), 1200, path + ' is 1200 wide');
  assert.equal(bytes.readUInt32BE(20), 630, path + ' is 630 tall');
  assert.equal(bytes[24], 8, path + ' is 8-bit');
  assert.equal(bytes[25], 2, path + ' is RGB');
  let off = 8;
  let inflated = null;
  while (off < bytes.length) {
    const len = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    if (type === 'IDAT') inflated = zlibSmoke.inflateSync(bytes.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  assert.ok(inflated && inflated.length === 630 * (1 + 1200 * 3), path + ' inflates to 630 RGB scanlines with zlib');
  return bytes;
};
const gapsPng = await checkPng('/card/gaps.png');
await checkPng('/card/index.png');
await checkPng('/card/overview.png');
await checkPng('/card/diem.png');
await checkPng('/card/cheapest.png');
await checkPng('/card/antseed.png');
await checkPng('/card/surplus.png');
await checkPng('/card/sources.png');
await checkPng('/card/cache.png');
const spreadPng = await checkPng('/card/spread.png?slug=gemini-4-carbon');
assert.ok(spreadPng.length > 1000 && gapsPng.length > 1000, 'PNG cards have pixel data');
const spreadCard = await call('/card/spread.svg?slug=gemini-4-carbon');
for (const s of ['venice', 'openrouter', 'antseed', 'surplus', '0.75 x input + 0.25 x output']) assert.ok(spreadCard.text.includes(s), 'spread card names ' + s);
const badSpread = await call('/card/spread.png?slug=no-such-model');
assert.equal(badSpread.res.status, 404);
console.log(`v4 cards: 9 PNG cards (gaps ${gapsPng.length}b, spread ${spreadPng.length}b), spread by slug, zlib decode ok`);

// a failed DIEM read on a card says "unavailable", never 0
const realFetchDi = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (/base\.org|publicnode|llamarpc|merkle|drpc/.test(String(url))) return new Response('down', { status: 503 });
  return realFetchDi(url, init);
};
const worker4 = (await import(`../worker/index.js?smoke=4`)).default;
const noDiemRes = await worker4.fetch(new Request('https://app-price-board.example/card/diem.svg'), {}, {});
const noDiemText = await noDiemRes.text();
assert.ok(noDiemText.includes('unavailable'), 'failed DIEM card says unavailable');
assert.ok(!/>0(\.00)?</.test(noDiemText), 'never a shown zero for a failed read');
const noDiemStats = await (await worker4.fetch(new Request('https://app-price-board.example/api/stats'), {}, {})).json();
assert.equal(noDiemStats.diem.unavailable, true);
assert.equal(noDiemStats.diem.staked, null, 'stats keeps a failed read null, never 0');
console.log(`unavailable DIEM card: ${noDiemRes.status}, says unavailable, no zero`);

const csv = await call('/api/prices.csv');
assert.ok(csv.text.split('\n')[0].includes('surplus_spot_in') && csv.text.includes('free'), 'CSV has surplus columns and free flag');

// ── v5: /stats page, badges, extended /api/stats ──
const stats5 = (await call('/api/stats')).body;
assert.ok(Array.isArray(stats5.gap_histogram.buckets) && stats5.gap_histogram.buckets.length === 5, 'gap histogram with 5 buckets');
assert.ok(stats5.gap_histogram.buckets.reduce((a, b) => a + b.count, 0) === stats5.gap_histogram.total, 'bucket counts add up to total');
assert.ok(stats5.antseed.concentration, 'antseed concentration present');
assert.ok(stats5.antseed.concentration.top1_share_pct > 0, 'top1 share computed');
assert.ok(stats5.surplus.spot_stats, 'surplus spot_stats present');
assert.ok(typeof stats5.surplus.spot_stats.median_live_discount_pct === 'number', 'median live discount across matched models');
assert.ok(stats5.diem.trend.points >= 1, 'diem trend kept');
assert.ok(stats5.badges.site === '/badge/site.svg' && stats5.stats_page === '/stats', 'api/stats points at /stats and badges');
console.log(`v5 stats: histogram ${JSON.stringify(stats5.gap_histogram.buckets.map((b) => b.count))} · top1 ${stats5.antseed.concentration.top1_share_pct}% · spot median ${stats5.surplus.spot_stats.median_live_discount_pct}%`);

const statsPage = await call('/stats');
assert.equal(statsPage.res.status, 200);
assert.ok(statsPage.res.headers.get('content-type').includes('text/html'));
assert.ok(statsPage.text.startsWith('<!doctype html>') && statsPage.text.includes('name="viewport"'), 'stats is a mobile-first html page');
assert.ok(!/<script/.test(statsPage.text), 'stats has no client script or fetch');
const svgs = (statsPage.text.match(/<svg /g) || []).length;
assert.ok(svgs >= 3, `stats renders inline SVG charts (saw ${svgs})`);
assert.ok((statsPage.text.match(/<\/svg>/g) || []).length === svgs, 'every chart svg closes');
for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'ul', 'li', 'pre', 'span', 'header', 'footer']) {
  const open = (statsPage.text.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
  const close = (statsPage.text.match(new RegExp('</' + t + '>', 'g')) || []).length;
  assert.equal(open, close, `stats ${t} tags balance`);
}
for (const s of ['Gap histogram', '&gt;=99%', 'AntSeed on-chain stats', 'Top 1 share of 24h', 'DIEM supply and staked', 'Surplus Intelligence spot discounts', 'What this is and isn', 'Settled seller revenue is what buyers paid', 'varies per offer', 'DIEM is counts only', '/badge/site.svg', 'Markdown', 'HTML']) {
  assert.ok(statsPage.text.includes(s), `stats page has: ${s}`);
}
assert.ok(!/NaN|undefined/.test(statsPage.text), 'stats page has no NaN/undefined');
console.log(`v5 /stats: ${statsPage.text.length} bytes, ${svgs} inline SVG charts, badge snippets, honest note`);

const siteBadge = await call('/badge/site.svg');
assert.equal(siteBadge.res.status, 200);
assert.ok(siteBadge.res.headers.get('content-type').includes('image/svg+xml'), 'site badge is image/svg+xml');
assert.ok(siteBadge.text.startsWith('<svg') && siteBadge.text.includes('</svg>'), 'site badge svg');
assert.ok(siteBadge.text.includes('inference prices') && siteBadge.text.includes('matched'), 'site badge names the board and matched count');
const modelBadgeRes = await call('/badge/gemini-4-carbon.svg');
assert.equal(modelBadgeRes.res.status, 200);
assert.ok(modelBadgeRes.text.includes('cheapest $') && modelBadgeRes.text.includes('gemini-4-carbon'), 'model badge shows source cheapest $in/$out');
const noBadge = await call('/badge/no-such-model.svg');
assert.equal(noBadge.res.status, 404, 'unknown model badge is 404');
const mp5 = await call('/m/gemini-4-carbon');
assert.ok(mp5.text.includes('/badge/gemini-4-carbon.svg') && mp5.text.includes('/badge/gemini-4-carbon.svg'), 'model page embeds its badge and snippet');
const llms5 = await call('/llms.txt');
for (const s of ['/stats', '/badge/site.svg', '/badge/<slug>.svg', 'gap_histogram', 'spot_stats', 'concentration']) assert.ok(llms5.text.includes(s), `llms.txt names ${s}`);
console.log(`v5 badges: site ${siteBadge.text.length}b, model ${modelBadgeRes.text.length}b, unknown 404; llms.txt updated`);

// v6: the daily inference price index, biggest movers since yesterday, the sitemap
const st6 = (await call('/api/stats')).body;
assert.ok(st6.index && st6.index.today, '/api/stats serves the daily index');
const idx6 = st6.index.today;
assert.equal(idx6.day, today);
assert.equal(idx6.median_gap_pct, st6.pricing.median_gap_pct, 'index gap is today pricing gap');
assert.equal(idx6.avg_gap_pct, st6.pricing.avg_gap_pct);
assert.equal(idx6.matched, st6.matched_rows, 'index matched is today matched');
assert.equal(idx6.free_rows, st6.free_rows);
assert.equal(idx6.source_wins.total, st6.pricing.source_wins.total);
assert.equal(idx6.source_wins.antseed, st6.pricing.source_wins.antseed);
assert.equal(idx6.diem_staked, st6.diem.staked, 'index DIEM staked is today read');
assert.ok(idx6.total_models && idx6.total_models.venice > 0 && idx6.total_models.openrouter > 0, 'per-source model counts stored');
assert.equal(typeof idx6.cheapest_blend_usd, 'number');
assert.equal(typeof idx6.median_cheapest_usd, 'number');
assert.equal(db.index.size, 1, 'one price_index row for the day, however many requests were made');
const storedIdx = db.index.get(today);
assert.equal(typeof storedIdx.source_wins, 'string', 'source_wins stored as json text');
assert.equal(typeof storedIdx.total_models, 'string', 'total_models stored as json text');
assert.equal(JSON.parse(storedIdx.source_wins).total, idx6.source_wins.total);
console.log(`v6 index: ${today} median gap ${idx6.median_gap_pct}% · matched ${idx6.matched} · wins ${JSON.stringify(idx6.source_wins)} · median cheapest $${idx6.median_cheapest_usd} · DIEM staked ${idx6.diem_staked} (one row stored)`);

const w6 = (await import(`../worker/index.js?smoke=6`)).default;
const movers6 = await (await w6.fetch(new Request('https://app-price-board.example/api/movers'), env, {})).json();
assert.equal(movers6.against_day, yday, 'movers compare against the last stored snapshot');
assert.ok(movers6.count >= 1 && movers6.count <= 12, `top 12 movers (saw ${movers6.count})`);
assert.equal(movers6.movers[0].slug, 'gemini-4-carbon');
assert.equal(movers6.movers[0].source, 'venice');
assert.equal(movers6.movers[0].field, 'input');
assert.equal(movers6.movers[0].from, 4.5);
assert.equal(movers6.movers[0].to, 5);
assert.equal(movers6.movers[0].dir, 'up');
assert.ok(movers6.movers.every((m) => m.url.startsWith('/m/') && 'delta_usd' in m && 'pct' in m && (m.dir === 'up' || m.dir === 'down')), 'every mover has prices, delta, pct, dir and a link');
for (let i = 1; i < movers6.movers.length; i++) assert.ok(movers6.movers[i - 1].abs_delta_usd >= movers6.movers[i].abs_delta_usd, 'sorted by size of change');
console.log(`v6 movers: ${movers6.count} of ${movers6.total_changes} changes vs ${movers6.against_day}, #1 ${movers6.movers[0].slug} ${movers6.movers[0].source} ${movers6.movers[0].field} ${movers6.movers[0].from} -> ${movers6.movers[0].to} (${movers6.movers[0].dir})`);

const sitemap = await call('/sitemap.xml');
assert.equal(sitemap.res.status, 200);
assert.ok(sitemap.text.startsWith('<?xml') && sitemap.text.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'));
for (const loc of ['https://app-price-board.example/', 'https://app-price-board.example/stats', 'https://app-price-board.example/llms.txt']) assert.ok(sitemap.text.includes(`<loc>${loc}</loc>`), `sitemap lists ${loc}`);
for (const slug of [...prices.rows, ...prices.free_rows].map((r) => r.slug)) assert.ok(sitemap.text.includes(`/m/${slug}</loc>`), `sitemap lists /m/${slug}`);
assert.ok(sitemap.text.includes(`<lastmod>${today}</lastmod>`), 'lastmod is today');
console.log(`v6 sitemap: ${(sitemap.text.match(/<loc>/g) || []).length} urls (home, /stats, /llms.txt and every /m/<slug>), lastmod ${today}`);

// v6 documented where the API is described: the generated /llms.txt and the 404 endpoint list
const llms6 = await call('/llms.txt');
for (const s of ['daily inference price index', 'index.today', 'index.yesterday', 'source_wins', 'median_cheapest_usd', 'cheapest_blend_usd', 'diem_staked', 'total_models', '/api/movers', '/sitemap.xml']) {
  assert.ok(llms6.text.includes(s), `llms.txt documents ${s}`);
}
const notFound6 = await call('/api/no-such-endpoint');
assert.equal(notFound6.res.status, 404);
for (const ep of ['/api/movers?n=', '/sitemap.xml', '/api/stats', '/card/<name>.png', '/stats']) {
  assert.ok((notFound6.body?.endpoints ?? []).includes(ep), `the 404 endpoint list names ${ep}`);
}
console.log(`v6 docs: llms.txt documents the daily index fields, /api/movers and /sitemap.xml; the 404 endpoint list names both`);

// seed a yesterday index row so the history chart draws a line and the delta line has a yesterday
db.index.set(yday, {
  day: yday, median_gap_pct: 80, avg_gap_pct: 70, matched: 3, free_rows: 1,
  source_wins: JSON.stringify({ venice: 1, openrouter: 0, antseed: 2, surplus: 0, total: 3 }),
  cheapest_blend_usd: 0.05, median_cheapest_usd: 0.2, diem_staked: 29400.01,
  total_models: JSON.stringify({ venice: 3, openrouter: 3, antseed: 2, surplus: 2, surplus_markets: 2, free_rows: 1 }),
  created_at: `${yday}T00:05:00.000Z`, updated_at: null,
});
const w7 = (await import(`../worker/index.js?smoke=7`)).default;
const st7 = await (await w7.fetch(new Request('https://app-price-board.example/api/stats'), env, {})).json();
assert.equal(st7.index.history.length, 2, 'the last two stored days');
assert.deepEqual(st7.index.history.map((r) => r.day), [yday, today], 'oldest first');
assert.equal(st7.index.yesterday.day, yday);
assert.equal(st7.index.yesterday.median_gap_pct, 80);
assert.equal(st7.index.delta.against_day, yday);
assert.equal(st7.index.delta.median_gap_pct, Math.round((st7.index.today.median_gap_pct - 80) * 10) / 10);
assert.equal(st7.index.delta.diem_staked, Math.round((st7.index.today.diem_staked - 29400.01) * 100) / 100);
console.log(`v6 index history: ${st7.index.history.length} days from ${st7.index.from_day} · delta vs ${st7.index.delta.against_day}: median gap ${st7.index.delta.median_gap_pct} pts, matched ${st7.index.delta.matched}, DIEM staked ${st7.index.delta.diem_staked}`);

const statsPage6 = await (async () => {
  const res = await w7.fetch(new Request('https://app-price-board.example/stats'), env, {});
  return { res, text: await res.text() };
})();
assert.equal(statsPage6.res.status, 200);
for (const s of ['Daily price index', 'id="index-delta"', `Index vs ${yday}`, 'Index history', 'Biggest movers since yesterday', 'id="movers"', '+$0.50', 'Gemini 4 Carbon']) assert.ok(statsPage6.text.includes(s), `/stats has ${s}`);
assert.ok((statsPage6.text.match(/<polyline/g) || []).length >= 2, 'the index history chart draws its lines (plus the DIEM line)');
assert.ok(!/NaN|undefined/.test(statsPage6.text), 'no NaN or undefined on /stats');
console.log(`v6 /stats: ${statsPage6.text.length} bytes, ${(statsPage6.text.match(/<svg /g) || []).length} inline SVG charts, index delta line + movers table`);
assert.equal(db.index.size, 2, 'still one row per day after every request');

// the index card reads the same index block /api/stats serves — never its empty state once a row is stored
const idxCardRes = await w7.fetch(new Request('https://app-price-board.example/card/index.svg'), env, {});
assert.equal(idxCardRes.status, 200);
const idxCard = await idxCardRes.text();
assert.ok(!idxCard.includes('no index row yet'), 'the index card renders today\'s stored row, not its empty state');
const it7 = st7.index.today;
for (const s of [`${it7.median_gap_pct}%`, `${it7.matched} matched models`, 'CHEAPEST SOURCE', 'matched models', `INDEX VS ${yday}`, '<polyline']) assert.ok(idxCard.includes(s), `index card has ${s}`);
for (const [k, label] of Object.entries({ venice: 'Venice', openrouter: 'OpenRouter', antseed: 'AntSeed', surplus: 'Surplus' })) {
  if (it7.source_wins && it7.source_wins[k] > 0) assert.ok(idxCard.includes(`${label} ${it7.source_wins[k]}`), `index card lists the ${label} win count`);
}
if (Number.isFinite(Number(it7.median_cheapest_usd))) assert.ok(idxCard.includes('median cheapest'), 'index card shows the median cheapest blended price');
assert.ok(!/NaN|undefined/.test(idxCard), 'no NaN or undefined on the index card');
const idxPngRes = await w7.fetch(new Request('https://app-price-board.example/card/index.png'), env, {});
assert.equal(idxPngRes.status, 200);
assert.equal(idxPngRes.headers.get('content-type'), 'image/png');
const idxPngBytes = Buffer.from(new Uint8Array(await idxPngRes.arrayBuffer()));
assert.equal(idxPngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'the index card PNG is a PNG');
assert.equal(idxPngBytes.readUInt32BE(16), 1200, 'index card PNG is 1200 px wide');
assert.equal(idxPngBytes.readUInt32BE(20), 630, 'index card PNG is 630 px tall');
console.log(`v6 index card: /card/index.svg renders today's row (median gap ${it7.median_gap_pct}%, ${it7.matched} matched, wins ${JSON.stringify(it7.source_wins)}, median cheapest $${it7.median_cheapest_usd}) vs ${yday}, ${idxPngBytes.length}-byte PNG`);


// ── v7: a failing Surplus /api/markets read is unavailable (never 0), keeps the last good read, and
// the index spot columns are migrated on an older table ──
{
  const realFetch = globalThis.fetch;
  let marketsDown = true;
  globalThis.fetch = async (url, init = {}) => {
    if (marketsDown && String(url).startsWith('https://api.surplusintelligence.ai/api/markets')) return new Response('down', { status: 503 });
    return realFetch(url, init);
  };
  // 1) no last good read: unavailable everywhere, never 0
  const wv = (await import('../worker/index.js?smoke=v7a')).default;
  const dbv = fakeD1();
  const envv = { DB: dbv };
  const jv = async (path) => { const r = await wv.fetch(new Request('https://app-price-board.example' + path), envv, {}); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch {} return { r, t, b }; };
  const hv = await jv('/api/health');
  assert.equal(hv.b.surplus_markets, 'unavailable');
  assert.equal(hv.b.surplus_markets_count, null, 'health never shows 0 markets for a failed spot read');
  assert.equal(hv.b.surplus_spot_matched, null, 'health never shows 0 spot asks for a failed spot read');
  const sv = await jv('/api/stats');
  assert.equal(sv.b.surplus.markets_ok, false);
  assert.equal(sv.b.surplus.markets, null);
  assert.equal(sv.b.surplus.spot_stats.markets, null);
  assert.equal(sv.b.surplus.spot_stats.spot_models, null, 'never 0 spot asks');
  assert.equal(sv.b.surplus.spot_stats.available, false);
  assert.equal(sv.b.index.today.spot_ok, false);
  assert.equal(sv.b.index.today.surplus_markets, null);
  assert.equal(dbv.index.size, 0, 'a spot-less read writes no index row');
  const pv = await jv('/api/prices');
  assert.equal(pv.b.surplus.spot_matched, null);
  assert.equal(pv.b.counts.surplus_markets, null);
  const spv = await jv('/stats');
  assert.ok(spv.t.includes('empty, not zero'));
  const spotSec = spv.t.slice(spv.t.indexOf('Surplus Intelligence spot discounts'));
  assert.ok(!/>0<\/div>/.test(spotSec.slice(0, 4000)), '/stats shows no tile reading 0 for the failed spot read');
  const cv = await jv('/card/surplus.svg');
  assert.ok(cv.t.includes('unavailable') && cv.t.includes('empty, not zero'));
  assert.ok(!/>0(\.00+)?</.test(cv.t), 'the surplus card draws no 0');
  console.log('v7 spot read failed: /api/health, /api/stats, /api/prices, /stats and /card/surplus.svg all say unavailable — null, never 0');

  // 2) a last good read in D1 stands in, marked stale
  const dbv2 = fakeD1();
  dbv2.surplusLast = { json: JSON.stringify(SURPLUS_MARKETS), markets: SURPLUS_MARKETS.markets.length, read_at: '2026-12-27T22:00:00.000Z' };
  const envv2 = { DB: dbv2 };
  const wv2 = (await import('../worker/index.js?smoke=v7b')).default;
  const jv2 = async (path) => { const r = await wv2.fetch(new Request('https://app-price-board.example' + path), envv2, {}); const t = await r.text(); let b = null; try { b = JSON.parse(t); } catch {} return { r, t, b }; };
  const hv2 = await jv2('/api/health');
  assert.equal(hv2.b.surplus_markets, 'stale (last good read)');
  assert.equal(hv2.b.surplus_markets_count, SURPLUS_MARKETS.markets.length, 'health shows the last good count, never 0');
  assert.equal(hv2.b.surplus_markets_read_at, '2026-12-27T22:00:00.000Z');
  const sv2 = await jv2('/api/stats');
  assert.equal(sv2.b.surplus.markets_ok, true);
  assert.equal(sv2.b.surplus.markets_stale, true);
  assert.equal(sv2.b.surplus.markets, SURPLUS_MARKETS.markets.length);
  assert.equal(sv2.b.index.today.spot_ok, true, 'the last good read still writes the day index');
  console.log('v7 spot read failed with a last good read in D1: health says stale (last good read), the day index still stores (spot_ok true)');

  // 3) an older price_index table (no v7 columns) gets them, and a table that cannot be altered falls back
  marketsDown = false;
  const wv3 = (await import('../worker/index.js?smoke=v7c')).default;
  const dbv3 = fakeD1({ indexSchema: 'v6' });
  const envv3 = { DB: dbv3 };
  const rv3 = await wv3.fetch(new Request('https://app-price-board.example/api/stats'), envv3, {});
  assert.equal(rv3.status, 200);
  for (const c of IDX_SPOT_COLS) assert.ok(dbv3.indexCols.has(c), `migrated ${c}`);
  const todayRow = [...dbv3.index.values()].find((r) => r.day === today);
  assert.equal(todayRow.spot_ok, 1, 'the day row carries spot_ok after the migration');
  const wv4 = (await import('../worker/index.js?smoke=v7d')).default;
  const dbv4 = fakeD1({ indexSchema: 'v6', alterFails: true });
  const envv4 = { DB: dbv4 };
  const rv4 = await wv4.fetch(new Request('https://app-price-board.example/api/stats'), envv4, {});
  assert.equal(rv4.status, 200);
  assert.ok([...dbv4.index.values()].some((r) => r.day === today), 'a table that cannot be altered still stores the day, with the v6 columns');
  console.log('v7 price_index migration: 3 spot columns added on a pre-v7 table, and the v6-column fallback stores the day');
  globalThis.fetch = realFetch;
}

// ── v8: the /changes page, the cron daily job (scheduled) and the cron record in /api/health ──
{
  // 1) /changes is a server-rendered page of the day's changes, with the day selector and the Atom link
  const ch = await call('/changes');
  assert.equal(ch.res.status, 200);
  assert.ok(ch.res.headers.get('content-type').includes('text/html'));
  assert.ok(ch.text.startsWith('<!doctype html>'));
  assert.ok(ch.text.includes(`Price changes — ${today}`), '/changes defaults to today');
  assert.ok(ch.text.includes('against ' + yday), '/changes compares against the previous stored day');
  assert.ok(ch.text.includes('Every price change') && ch.text.includes('Changes by source'));
  assert.ok(ch.text.includes('href="/feed.xml"') && ch.text.includes('href="/stats"') && ch.text.includes('application/atom+xml'));
  assert.ok(ch.text.includes(`href="/changes?date=${yday}"`), 'the day selector links to the stored days');
  assert.ok(ch.text.includes('overflow-x:auto'), 'tables scroll on a phone');
  assert.ok(ch.text.includes('href="/m/gemini-4-carbon"'), 'each model links to its page');
  assert.ok(!/NaN|undefined/.test(ch.text), 'no NaN or undefined on /changes');
  const chd = await call(`/changes?date=${yday}`);
  assert.equal(chd.res.status, 200);
  assert.ok(chd.text.includes(`Price changes — ${yday}`), '?date= picks a stored day');
  const chNone = await call('/changes?date=2020-01-01');
  assert.equal(chNone.res.status, 200);
  assert.ok(chNone.text.includes('No snapshot is stored for 2020-01-01'), 'an unknown day is named, not silently today');
  console.log(`v8 /changes: ${ch.text.length} bytes, ${today} vs ${yday}, day selector + Atom link + per-source counts; ?date= works`);

  // 2) the cron daily job: a fresh day + DB, scheduled() writes the snapshot and index row with no visit
  const wv8 = (await import('../worker/index.js?smoke=v8')).default;
  const dbv8 = fakeD1();
  const envv8 = { DB: dbv8 };
  const h0 = await wv8.fetch(new Request('https://app-price-board.example/api/health'), envv8, {});
  const h0b = JSON.parse(await h0.text());
  assert.ok(h0b.cron, '/api/health has a cron block');
  assert.equal(h0b.cron.last_run_at, null, 'no run yet: last_run_at null, never a fake time');
  assert.equal(h0b.cron.ok, null, 'never true before a run');
  assert.equal(h0b.cron.age_hours, null);
  assert.equal(h0b.cron_schedule, '5 0 * * *');
  const run = await wv8.scheduled({ cron: '5 0 * * *', scheduledTime: Date.now() }, envv8, { waitUntil: (p) => p });
  assert.equal(run.ok, true, `the scheduled run succeeded: ${run.note}`);
  assert.equal(run.cron, '5 0 * * *');
  assert.equal(dbv8.rows.size, 1, 'the cron wrote the day snapshot with no request at all');
  assert.equal(dbv8.index.size, 1, 'the cron wrote the day price_index row with no request at all');
  assert.equal(dbv8.cronRuns.length, 1, 'the run is recorded in cron_runs');
  assert.equal(dbv8.cronRuns[0].ok, 1);
  const h1 = await wv8.fetch(new Request('https://app-price-board.example/api/health'), envv8, {});
  const h1b = JSON.parse(await h1.text());
  assert.equal(h1b.cron.ok, true, '/api/health shows the cron run as ok');
  assert.equal(h1b.cron.last_day, today);
  assert.ok(h1b.cron.last_run_at);
  assert.ok(typeof h1b.cron.age_hours === 'number' && h1b.cron.age_hours < 1);
  // a second run the same day writes nothing again but is still recorded ok
  const run2 = await wv8.scheduled({ cron: '5 0 * * *' }, envv8, { waitUntil: (p) => p });
  assert.equal(run2.ok, true);
  assert.equal(dbv8.rows.size, 1, 'still one snapshot row for the day');
  assert.equal(dbv8.index.size, 1, 'still one index row for the day');
  assert.equal(dbv8.cronRuns.length, 2, 'both runs recorded');
  console.log('v8 cron: scheduled() writes the day snapshot + index row with no visit, records the run in cron_runs, and /api/health.cron surfaces it (null before the first run)');
}
// v9: per-row freshness on the live routes — the matched split, each source's own read time, and a
// stale read flagged with its age (never hidden, never a bare "stale")
{
  const p = (await call('/api/prices')).body;
  const m = p.rows.filter((r) => r.matched && r.cheapest);
  assert.ok(m.length >= 1, 'v9: a matched priced row exists');
  assert.ok(m[0].matched_at_by_source && m[0].matched_at_by_source.venice, 'v9: the row carries each source read time');
  assert.ok(m[0].oldest_source && typeof m[0].oldest_source_age_at_match === 'number', 'v9: the row carries the oldest source and its age');
  assert.ok(p.counts.matched_all_fresh + p.counts.matched_with_stale_flagged === p.counts.matched_total, 'v9: the matched split adds up');
  const st = (await call('/api/stats')).body;
  assert.ok(Array.isArray(st.matched_list) && st.matched_list.length === m.length, 'v9: /api/stats matched_list has one entry per matched row');
  assert.equal(st.matched_total, p.counts.matched_total, 'v9: /api/stats agrees with /api/prices on matched_total');
  assert.equal(st.matched_all_fresh + st.matched_with_stale_flagged, st.matched_total, 'v9: the stats split adds up');
  const statsPage = await call('/stats');
  assert.ok(statsPage.text.includes('id="freshness"'), 'v9: /stats has the matched freshness section');
  assert.ok(statsPage.text.includes('matched_at_by_source'), 'v9: and names the JSON field');
  const idxCard = await call('/card/index.svg');
  assert.ok(idxCard.text.includes('matched_total'), 'v9: the index card prints the split');
  // a stale Surplus spot read: flagged with its age, still counted in matched_total
  const wv9 = (await import('../worker/index.js?smoke=v9')).default;
  const dbv9 = fakeD1();
  dbv9.surplusLast = { json: JSON.stringify(SURPLUS_MARKETS), markets: SURPLUS_MARKETS.markets.length, read_at: new Date(Date.now() - 3600 * 1000).toISOString() };
  const envv9 = { DB: dbv9 };
  const realFetch = globalThis.fetch;
  const prevMarkets = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://api.surplusintelligence.ai/api/markets')) return new Response('down', { status: 503 });
    return prevMarkets(url, init);
  };
  const p9res = await wv9.fetch(new Request('https://app-price-board.example/api/prices'), envv9, {});
  const p9 = JSON.parse(await p9res.text());
  globalThis.fetch = realFetch;
  assert.equal(p9.surplus.markets_stale, true, 'v9: the spot read is served stale');
  const staleRow = p9.rows.find((r) => r.matched && Array.isArray(r.stale_sources) && r.stale_sources.includes('surplus'));
  assert.ok(staleRow, 'v9: a matched row flags the stale source');
  assert.equal(staleRow.matched_all_fresh, false);
  assert.ok(/^stale, /.test(staleRow.stale_sources_detail[0].label), 'v9: the stale source prints its age, never a bare "stale"');
  assert.ok(p9.counts.matched_with_stale_flagged >= 1 && p9.counts.matched_with_stale_flagged < p9.counts.matched_total, 'v9: stale-flagged is a subset of matched_total');
  console.log(`v9 freshness: ${m.length} matched rows, split total ${p.counts.matched_total} / all_fresh ${p.counts.matched_all_fresh} / stale_flagged ${p.counts.matched_with_stale_flagged}; oldest source ${m[0].oldest_source} ${m[0].oldest_source_age_at_match}s; stale label "${staleRow.stale_sources_detail[0].label}"`);
}
// v10: the workload cost calculator at /calculator
{
  const calc = await call('/calculator');
  assert.equal(calc.res.status, 200, '/calculator answers 200');
  assert.ok(calc.text.includes('<title>Workload cost calculator'), 'calculator title');
  for (const s of ['id="calc-model"', 'id="calc-model-list"', 'id="calc-in"', 'id="calc-out"', 'id="calc-result"', 'data-preset="chat"', 'data-preset="coding"', '2M in / 0.3M out per day', '20M in / 2M out per day', "fetch('/api/prices')", '/calculator?model=', '0.75 x input + 0.25 x output', 'never $0']) {
    assert.ok(calc.text.includes(s), `calculator page has ${s}`);
  }
  assert.ok(!/NaN|undefined/.test(calc.text), 'no NaN or undefined on /calculator');
  assert.ok(!/src="https?:/.test(calc.text), 'nothing loaded from outside');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'ul', 'li', 'button', 'datalist', 'label', 'noscript', 'header', 'footer']) {
    const open = (calc.text.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (calc.text.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `/calculator ${t} tags balance`);
  }
  const sm = await call('/sitemap.xml');
  assert.ok(sm.text.includes('<loc>https://app-price-board.example/calculator</loc>'), 'sitemap lists /calculator');
  const ll = await call('/llms.txt');
  assert.ok(ll.text.includes('/calculator'), 'llms.txt names /calculator');
  const nf = await call('/api/nope');
  assert.ok(nf.body.endpoints.includes('/calculator'), 'the 404 endpoint list names /calculator');
  const stp = await call('/stats');
  assert.ok(stp.text.includes('href="/calculator"'), '/stats links to /calculator');
  const chp = await call('/changes');
  assert.ok(chp.text.includes('href="/calculator"'), '/changes links to /calculator');
  console.log(`v10 calculator: /calculator ${calc.text.length} bytes, presets + datalist + /api/prices fetch; linked from /stats, /changes, sitemap and llms.txt`);
}
// v11: the MCP endpoint at POST /mcp (JSON-RPC 2.0) + /model/<slug>
{
  const post = async (body) => {
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }), env, {});
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { res, text, json };
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
  assert.equal(init.res.status, 200, '/mcp initialize 200');
  assert.equal(init.json.result.serverInfo.name, 'inference-price-board');
  assert.deepEqual(init.json.result.capabilities, { tools: {} });
  const notif = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.res.status, 202, 'notifications/initialized 202');
  assert.equal(notif.text, '', 'no body on a notification');
  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.json.result.tools.length, 13, '13 tools');
  const callRes = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } });
  const payload = JSON.parse(callRes.json.result.content[0].text);
  assert.ok(['venice', 'openrouter', 'antseed', 'surplus'].includes(payload.model.cheapest.source), 'get_model_price names the cheapest venue');
  assert.ok(payload.model.venice && payload.model.openrouter, 'get_model_price returns each source');
  const cheapest = await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 3 } } });
  const cp = JSON.parse(cheapest.json.result.content[0].text);
  assert.ok(cp.models.length >= 1 && cp.models.length <= 3, 'cheapest_models ranked');
  const unknown = await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'nope-nope' } } });
  assert.equal(unknown.json.result.isError, true, 'unknown model is isError:true');
  const badJson = await post('{oops');
  assert.equal(badJson.json.error.code, -32700, 'bad JSON is -32700');
  const badMethod = await post({ jsonrpc: '2.0', id: 6, method: 'nope/nope' });
  assert.equal(badMethod.json.error.code, -32601, 'unknown method is -32601');
  const batch = await post([
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'diem', arguments: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'price_index', arguments: {} } },
  ]);
  assert.ok(Array.isArray(batch.json) && batch.json.length === 2, 'batch answers 2 of 3 (notification dropped)');
  const diemOut = JSON.parse(batch.json[0].result.content[0].text);
  assert.ok(diemOut.staked > 0, 'diem tool returns staked count');
  const desc = await call('/mcp');
  assert.equal(desc.res.status, 200, 'GET /mcp 200');
  assert.equal(desc.body.endpoint, 'https://app-price-board.example/mcp');
  const mpModel = await call('/model/gemini-4-carbon');
  assert.equal(mpModel.res.status, 200, '/model/<slug> 200');
  assert.ok(mpModel.text.includes('Day (UTC)'), '/model page has the daily history table');
  const llmsMcp = await call('/llms.txt');
  assert.ok(llmsMcp.text.includes('/mcp') && llmsMcp.text.includes('get_model_price'), 'llms.txt names /mcp and its tools');
  console.log(`v11 mcp: initialize + 202 notification + ${list.json.result.tools.length} tools + get_model_price (${payload.model.cheapest.source} cheapest) + batch + -32700/-32601; GET /mcp ${desc.text.length}b; /model/<slug> ${mpModel.text.length}b`);
}
// v12: /api/usage traffic measurement (D1 request_log) + the stack bill on /calculator
{
  // a fetch that collects ctx.waitUntil promises, so the usage flush is awaited before we read
  const callW = async (path, headers = {}) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example' + path, { headers }), env, { waitUntil: (p) => { waits.push(p); } });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    await Promise.all(waits);
    return { res, text, body };
  };
  const before = env.DB.reqLog.size;
  await callW('/card/overview.png', { referer: 'https://farcaster.xyz/~/c/0x1', 'user-agent': 'Mozilla/5.0 Chrome/120' });
  await callW('/badge/site.svg', { referer: 'https://github.com/automato-live/awesome-x402-apis' });
  assert.ok(env.DB.reqLog.size > before, 'the request was written to request_log');
  const cardRow = [...env.DB.reqLog.values()].find((r) => r.path === '/card/overview.png' && r.referer_host === 'farcaster.xyz');
  assert.ok(cardRow, 'the card hit is logged with its referer host');
  assert.equal(cardRow.path_group, 'card');
  const badgeRow = [...env.DB.reqLog.values()].find((r) => r.path === '/badge/site.svg' && r.referer_host === 'github.com');
  assert.ok(badgeRow, 'the badge hit is logged with its referer host');
  assert.equal(badgeRow.path_group, 'badge');
  // an MCP tools/call is counted per tool name
  const mcpRes = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'diem', arguments: {} } }),
  }), env, { waitUntil: (p) => p });
  await mcpRes.text();
  await new Promise((r) => setTimeout(r, 30));
  const usage = await callW('/api/usage?fresh=1');
  assert.equal(usage.res.status, 200, '/api/usage answers 200');
  assert.equal(usage.body.days.length, 14, '14 days in the window');
  assert.equal(usage.body.window_days, 14);
  assert.equal(usage.body.today.recorded, true, 'today has recorded rows');
  assert.ok(usage.body.today.card_hits >= 1 && usage.body.today.badge_hits >= 1, 'card and badge hits counted');
  assert.equal(usage.body.today.embed_hits, usage.body.today.card_hits + usage.body.today.badge_hits, 'embed hits = card + badge');
  assert.ok(usage.body.today.top_referers.some((r) => r.host === 'farcaster.xyz'), 'top referers name the linking host');
  assert.ok(usage.body.mcp_tool_calls.tools.some((t) => t.tool === 'diem' && t.calls >= 1), 'MCP tool calls counted per tool');
  assert.ok(usage.body.days.every((d) => typeof d.recorded === 'boolean'), 'every day says whether it was recorded');
  // a failed request_log write never changes a response or a status code
  const failDb = fakeD1();
  failDb.batch = async () => { throw new Error('D1 down'); };
  failDb.prepare = ((orig) => (sql) => (/INSERT INTO request_log/.test(sql) || /CREATE TABLE IF NOT EXISTS request_log/.test(sql)) ? { bind() { return this; }, async run() { throw new Error('D1 down'); } } : orig(sql))(failDb.prepare);
  const envFail = { DB: failDb };
  const okRes = await worker.fetch(new Request('https://app-price-board.example/api/prices'), envFail, { waitUntil: (p) => p });
  assert.equal(okRes.status, 200, 'a 200 stays 200 when the usage write throws');
  await okRes.text();
  const nfRes = await worker.fetch(new Request('https://app-price-board.example/api/nope'), envFail, { waitUntil: (p) => p });
  assert.equal(nfRes.status, 404, 'a 404 stays 404 when the usage write throws');
  await nfRes.text();
  // the calculator carries the stack section and the stack math
  const calcPage = await call('/calculator');
  for (const s of ['id="calc-stack"', 'id="calc-stack-model"', 'id="calc-stack-in"', 'id="calc-stack-out"', 'id="calc-stack-add"', 'id="calc-stack-list"', 'id="calc-stack-result"', '?stack=slug:in:out,slug:in:out', 'Stack bill: several models at once']) {
    assert.ok(calcPage.text.includes(s), `/calculator has ${s}`);
  }
  const calcJs = [...calcPage.text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  assert.doesNotThrow(() => new Function(calcJs), 'the calculator script with the stack still parses');
  assert.ok(calcJs.includes('function stackOffers') && calcJs.includes('function parseStackParam'), 'the stack math is embedded in the page');
  const ll12 = await call('/llms.txt');
  assert.ok(ll12.text.includes('/api/usage') && ll12.text.includes('request_log'), 'llms.txt names /api/usage and request_log');
  assert.ok(ll12.text.includes('?stack=slug:in:out'), 'llms.txt documents the stack param');
  const nf12 = await call('/api/nope');
  assert.ok(nf12.body.endpoints.includes('/api/usage'), 'the 404 list names /api/usage');
  console.log(`v12 usage: /api/usage ${usage.text.length}b, ${usage.body.days_recorded} recorded day(s), today total ${usage.body.today.total} (card ${usage.body.today.card_hits}, badge ${usage.body.today.badge_hits}, embed ${usage.body.today.embed_hits}), mcp tool calls ${usage.body.mcp_tool_calls.total}; /calculator ${calcPage.text.length}b with the stack bill`);
}
// ── v13: embeddable, self-updating SVG charts (/chart/gap.svg, /chart/changes.svg) ──
{
  const gap = await call('/chart/gap.svg?days=14');
  assert.equal(gap.res.status, 200);
  assert.equal(gap.res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(gap.res.headers.get('cache-control'), 'public, max-age=300');
  assert.ok(gap.text.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') && gap.text.includes('viewBox="0 0 480 180"'));
  assert.ok(gap.text.includes('app-runway.automato.workers.dev'), 'attribution inside the gap chart');
  assert.ok(!/NaN|undefined/.test(gap.text));
  // the first day has an index row written by this smoke run: the chart draws it, not the empty panel
  assert.ok(!gap.text.includes('no data yet'), 'the gap chart has the day just recorded');
  assert.ok(gap.text.includes('median gap') && gap.text.includes('matched models'), 'inline text labels');
  const gapDark = await call('/chart/gap.svg?days=14&theme=dark');
  assert.ok(gapDark.text.includes('fill="#161b22"'), 'theme=dark');
  const gapClamp = await call('/chart/gap.svg?days=999');
  assert.ok(gapClamp.text.includes('of 90 days'), 'days clamped to 90');
  const gapBad = await call('/chart/gap.svg?days=14.5');
  assert.ok(gapBad.text.includes('of 14 days'), 'non-integer days falls back to 14');
  // changes: the first stored day has no earlier day to compare against -> a null count, dashed, not 0
  const ch = await call('/chart/changes.svg?days=14');
  assert.equal(ch.res.status, 200);
  assert.equal(ch.res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(ch.res.headers.get('cache-control'), 'public, max-age=300');
  assert.ok(ch.text.includes('app-runway.automato.workers.dev'));
  assert.ok(ch.text.includes('no data yet'), 'only one day stored: its count is null (nothing to compare), so the honest panel');
  assert.ok(!ch.text.includes('NaN') && !ch.text.includes('rx="2.5"'), 'no zero bar drawn');
  // an empty DB: both charts answer 200 with the grey "no data yet" panel, never a zero line
  const wEmpty = (await import('../worker/index.js?smoke=v13empty')).default;
  const emptyEnv = { DB: fakeD1() };
  for (const path of ['/chart/gap.svg', '/chart/changes.svg']) {
    const r = await wEmpty.fetch(new Request('https://app-price-board.example' + path), emptyEnv, {});
    const t = await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.ok(t.includes('no data yet') && t.includes('app-runway.automato.workers.dev'), path + ': honest empty state');
    assert.ok(!t.includes('<polyline') && !t.includes('rx="2.5"'), path + ': no zero data');
  }
  // the /cards gallery lists the badges and both charts with copy-paste markdown + html
  const cards13 = await call('/cards');
  assert.equal(cards13.res.status, 200);
  for (const sMark of ['id="embed"', '/chart/gap.svg?days=14', '/chart/changes.svg?days=14', '/badge/site.svg', 'Markdown', 'HTML', 'theme=dark', 'https://app-price-board.example/chart/gap.svg?days=14', 'https://app-price-board.example/stats']) {
    assert.ok(cards13.text.includes(sMark), '/cards#embed has ' + sMark);
  }
  assert.ok(cards13.text.includes('[![daily cross-venue inference price gap](https://app-price-board.example/chart/gap.svg?days=14)](https://app-price-board.example/stats)'), 'the gap chart markdown snippet links back to /stats');
  assert.ok(cards13.text.includes('&lt;a href=&quot;https://app-price-board.example/changes&quot;&gt;&lt;img src=&quot;https://app-price-board.example/chart/changes.svg?days=14&quot;'), 'the changes chart html snippet is escaped code linking back to /changes');
  // named in llms.txt, the 404 endpoint list, the board page, /stats, sitemap and /api/stats
  const ll13 = await call('/llms.txt');
  for (const s of ['/chart/gap.svg?days=14', '/chart/changes.svg?days=14', '/cards#embed', 'no data yet', 'theme=dark', 'daily_changes']) assert.ok(ll13.text.includes(s), 'llms.txt names ' + s);
  const nf13 = await call('/api/nope');
  assert.ok(nf13.body.endpoints.includes('/chart/gap.svg?days=14') && nf13.body.endpoints.includes('/chart/changes.svg?days=14'), 'the 404 list names both charts');
  const sm13 = await call('/sitemap.xml');
  assert.ok(sm13.text.includes('<loc>https://app-price-board.example/cards</loc>'), 'sitemap lists /cards');
  const st13 = await call('/api/stats');
  assert.ok(st13.body.charts && st13.body.charts.gap === '/chart/gap.svg?days=14' && st13.body.charts.changes === '/chart/changes.svg?days=14', '/api/stats names both charts');
  const stPage13 = await call('/stats');
  assert.ok(stPage13.text.includes('/cards#embed'), '/stats links to the embed gallery');
  const board13 = await call('/api/board');
  assert.ok(board13.res.status === 200);
  console.log(`v13 charts: /chart/gap.svg ${gap.text.length}b (${gap.text.includes('no data yet') ? 'empty' : 'drawn'}), /chart/changes.svg ${ch.text.length}b, /cards ${cards13.text.length}b with ${(cards13.text.match(/<pre>/g) || []).length} embed snippets; days clamped 1..90, theme=dark, attribution inside both SVGs`);
}
// ── v14: the install page, the server card, the registry manifest and per-tool attribution ──
{
  const hdrs = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  const inst = await worker.fetch(new Request('https://app-price-board.example/mcp', { headers: hdrs }), env, {});
  const instText = await inst.text();
  assert.equal(inst.status, 200);
  assert.ok(inst.headers.get('content-type').includes('text/html'), 'GET /mcp with Accept: text/html is HTML');
  const dec = instText.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (const s of ['npx -y mcp-remote https://app-price-board.example/mcp', '"type": "http"', '"url": "https://app-price-board.example/mcp"', 'claude mcp add --transport http inference-price-board', 'curl -s https://app-price-board.example/mcp', '"method":"initialize"', '"method":"tools/call"', 'keyless', 'read-only', 'Example output', 'Arguments:']) {
    assert.ok(dec.includes(s), 'the install page has ' + s);
  }
  for (const name of ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', 'daily_finding', 'cost_to_run', 'price_history', 'venue_spread', 'cleared_volume']) assert.ok(dec.includes('>' + name + '</h2>'), 'install page panel for ' + name);
  assert.ok(!/<script/i.test(instText) && !/src="https?:/.test(instText), 'no script, no external asset');
  // a real example output came from the live (stubbed) read, not a made-up number
  assert.ok(dec.includes('"median_gap_pct"') || dec.includes('"returned"'), 'an example output is a real payload');
  // JSON stays JSON for a client that asks for it
  const js = await worker.fetch(new Request('https://app-price-board.example/mcp', { headers: { accept: 'application/json' } }), env, {});
  const jsBody = await js.json();
  assert.ok(js.headers.get('content-type').includes('application/json'));
  assert.equal(jsBody.endpoint, 'https://app-price-board.example/mcp');
  // the server card + its alias
  for (const path of ['/.well-known/mcp.json', '/.well-known/mcp/server-card.json']) {
    const r = await worker.fetch(new Request('https://app-price-board.example' + path), env, {});
    const c = await r.json();
    assert.equal(r.status, 200, path + ' 200');
    assert.equal(c.name, 'inference-price-board');
    assert.equal(c.url, 'https://app-price-board.example/mcp');
    assert.equal(c.transport, 'streamable-http');
    assert.deepEqual(c.auth, { type: 'none', required: false });
    assert.deepEqual(c.tools.map((t) => t.name), ['get_model_price', 'cheapest_models', 'price_changes', 'price_index', 'diem', 'venue_leaderboard', 'inference_index', 'daily_finding', 'cost_to_run', 'price_history', 'venue_spread', 'cleared_volume', 'premium_streak']);
  }
  // the manifest file in the repo matches the code
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  assert.equal(manifest.name, 'io.github.automato-live/price-board');
  assert.deepEqual(manifest.remotes, [{ type: 'streamable-http', url: 'https://app-runway.automato.workers.dev/mcp' }]);
  // per-tool attribution: a real client handshake, then two tools/call, then the usage read
  const callW = async (path, init = {}) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example' + path, init), env, { waitUntil: (p) => { waits.push(p); } });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    await Promise.all(waits);
    return { res, text, body };
  };
  const postMcp = async (body) => callW('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Smoke Client', version: '1' } } });
  await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 1 } } });
  await postMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'price_changes', arguments: {} } });
  await postMcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bogus_tool', arguments: {} } });
  await new Promise((r) => setTimeout(r, 30));
  const u14 = await callW('/api/usage?fresh=1');
  assert.equal(u14.res.status, 200, '/api/usage 200');
  const t14 = Object.fromEntries(u14.body.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]));
  assert.ok(t14.cheapest_models >= 1 && t14.price_changes >= 1, 'tools/call attributed per tool name');
  assert.ok(t14.invalid >= 1, 'a bad tool name is counted as invalid, never dropped');
  assert.ok(u14.body.mcp_tool_calls.total >= 3);
  const m14 = Object.fromEntries(u14.body.mcp_methods.methods.map((m) => [m.method, m.calls]));
  assert.ok(m14['tools/call'] >= 3 && m14.initialize >= 1, 'methods attributed');
  assert.ok(u14.body.mcp_clients.clients.some((c) => c.client === 'smoke-client' && c.calls >= 1), 'the client name is attributed');
  assert.ok(u14.body.today.total === u14.body.today.page_views + u14.body.today.api_calls + u14.body.today.mcp_calls + u14.body.today.card_hits + u14.body.today.badge_hits + u14.body.today.feed_hits + u14.body.today.llms_hits + u14.body.today.sitemap_hits + u14.body.today.tool_calls + u14.body.today.other, 'attribution rows are never extra requests');
  console.log(`v14 mcp install: /mcp HTML ${instText.length}b with ${(dec.match(/<pre>/g) || []).length} code blocks; /.well-known/mcp.json + alias + server.json (io.github.automato-live/price-board); attribution: ${u14.body.mcp_tool_calls.total} tool calls (${JSON.stringify(t14)}), ${u14.body.mcp_methods.total} methods, ${u14.body.mcp_clients.total} client`);
}
// ── v15: the self-writing daily brief (GET /api/daily-brief) and the brief card (/card/brief.*) ──
{
  // the brief is computed only from the two stored snapshots: today's live read vs the seeded yday
  const brief = await call('/api/daily-brief');
  assert.equal(brief.res.status, 200, 'the brief is 200 with two stored days');
  assert.equal(brief.res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(brief.res.headers.get('cache-control'), 'public, max-age=300');
  const b = brief.body;
  assert.equal(b.day, today, 'the latest stored day');
  assert.equal(b.prev_day, yday, 'against the previous stored day');
  assert.equal(b.diff_checked, true, 'the direction words came from the stored diff');
  assert.ok(b.counts.changes >= 1 && b.counts.models >= 1, 'the stored diff has at least one move');
  assert.ok(b.biggest && b.biggest.from !== undefined && b.biggest.to !== undefined, 'the biggest move carries its old and new price');
  assert.equal(b.biggest.slug, 'gemini-4-carbon');
  assert.equal(b.biggest.source, 'venice');
  assert.equal(b.biggest.from, 4.5);
  assert.equal(b.biggest.to, 5);
  assert.equal(b.biggest.word, 'raised', '4.5 -> 5 is raised, never cut');
  assert.equal(b.biggest.direction, 'raised');
  assert.equal(b.biggest.halved, false);
  assert.ok(/raised/.test(b.headline) && !/cut|halved/.test(b.headline), `headline says raised: ${b.headline}`);
  assert.ok(b.text.length <= 250, `text ${b.text.length} <= 250`);
  assert.ok(b.text.includes('https://app-runway.automato.workers.dev'), 'the text carries the board link');
  assert.ok(b.text.includes('4.5') && b.text.includes('5'), 'the text carries the old and new price');
  assert.ok(/raised/.test(b.text) && !/cut|halved/.test(b.text), `text says raised: ${b.text}`);
  for (const d of b.directions_from) {
    assert.ok((d.to > d.from && d.word === 'raised') || (d.to < d.from && d.word === 'cut'), `${d.slug} ${d.source} ${d.field}: ${d.from} -> ${d.to} says ${d.word}`);
  }
  assert.equal(b.by_venue.venice >= 1, true, 'by_venue counts the venice move');
  // v15: top movers and the gap count, both from the same two stored snapshots
  assert.ok(Array.isArray(b.top_movers) && b.top_movers.length >= 1, 'top_movers is a list');
  assert.equal(b.top_movers_n, b.top_movers.length);
  assert.equal(b.top_movers[0].slug, b.biggest.slug, 'the top mover is the biggest move');
  assert.ok(b.top_movers.every((m) => m.from !== undefined && m.to !== undefined), 'every top mover carries its old and new price');
  assert.ok(b.gaps && b.gaps.unavailable === undefined, 'the gap block is measured');
  assert.equal(typeof b.gaps.models_with_gap, 'number');
  assert.equal(b.gaps.models_with_gap >= 1, true, 'the stored pair has at least one model with two priced sources');
  assert.ok(Number.isFinite(b.gaps.median_gap_pct), 'the median gap % is a number');
  assert.ok(b.gaps.note.includes('$0'), 'the gap note says a $0 offer never makes a gap');
  // the second read is the cached brief; ?fresh=1 bypasses the cache
  const again = await call('/api/daily-brief');
  assert.equal(again.body.cached, true, 'cached on the second read');
  assert.equal(again.body.text, b.text);
  const fresh = await call('/api/daily-brief?fresh=1');
  assert.equal(fresh.body.cached, false, '?fresh=1 bypasses the cache');
  // an empty D1: one stored day at most, so 503 unavailable:true — never a brief of zeros
  const w15 = (await import(`../worker/index.js?smoke=v15`)).default;
  const emptyEnv15 = { DB: fakeD1() };
  const none = await w15.fetch(new Request('https://app-price-board.example/api/daily-brief'), emptyEnv15, {});
  const noneBody = await none.json();
  assert.equal(none.status, 503, 'no stored snapshot: 503');
  assert.equal(none.headers.get('cache-control'), 'no-store');
  assert.equal(noneBody.unavailable, true);
  assert.equal(noneBody.diff_checked, false);
  assert.equal(noneBody.counts, undefined, 'never a zero count');
  assert.equal(noneBody.text, undefined, 'never a made-up post');
  assert.ok(/daily brief unavailable/.test(noneBody.error));
  // a snapshots table that cannot be read: the same 503, never a 200 of zeros
  const brokenDb = { prepare() { const st = { bind() { return st; }, async first() { throw new Error('D1 down'); }, async all() { throw new Error('D1 down'); }, async run() { return { success: true }; } }; return st; }, async batch() { return []; } };
  const broken = await w15.fetch(new Request('https://app-price-board.example/api/daily-brief'), { DB: brokenDb }, {});
  const brokenBody = await broken.json();
  assert.equal(broken.status, 503);
  assert.equal(brokenBody.unavailable, true);
  assert.equal(brokenBody.counts, undefined);
  assert.ok(/could not be read/.test(brokenBody.error));
  // the brief card: SVG + PNG of the same brief, and the honest "no data yet" when there is no pair
  const briefSvg = await call('/card/brief.svg');
  assert.equal(briefSvg.res.status, 200);
  assert.equal(briefSvg.res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.ok(briefSvg.text.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') && briefSvg.text.includes('viewBox="0 0 1200 630"'));
  assert.ok(briefSvg.text.includes('The daily brief'));
  assert.ok(briefSvg.text.includes(today) && briefSvg.text.includes(yday), 'names the two days compared');
  assert.ok(briefSvg.text.includes('4.5') && briefSvg.text.includes('5'), 'prints the old and new price');
  assert.ok(briefSvg.text.includes('raised'), 'and the direction word its pair supports');
  assert.ok(!/halved|doubled/.test(briefSvg.text), 'never the wrong direction word');
  assert.ok(!/NaN|undefined/.test(briefSvg.text));
  const briefPng = await checkPng('/card/brief.png');
  const briefEmpty = await w15.fetch(new Request('https://app-price-board.example/card/brief.svg'), emptyEnv15, {});
  const briefEmptyText = await briefEmpty.text();
  assert.equal(briefEmpty.status, 200);
  assert.ok(briefEmptyText.includes('no data yet'), 'the brief card with no pair says no data yet');
  assert.ok(!/>0<\/text>/.test(briefEmptyText), 'no 0 drawn for a missing brief');
  // named where the API is described
  const ll15 = await call('/llms.txt');
  for (const s of ['/api/daily-brief', '/card/brief.svg', '/card/brief.png', 'diff_checked']) assert.ok(ll15.text.includes(s), 'llms.txt names ' + s);
  const nf15 = await call('/api/nope');
  assert.ok(nf15.body.endpoints.includes('/api/daily-brief') && nf15.body.endpoints.includes('/card/brief.png'), 'the 404 list names the brief and its card');
  console.log(`v15 daily brief: ${b.day} vs ${b.prev_day}, ${b.counts.changes} changes / ${b.counts.models} models (cut ${b.counts.cut}, raised ${b.counts.raised}, halved ${b.counts.halved}, doubled ${b.counts.doubled}); biggest ${b.biggest.slug} ${b.biggest.source} ${b.biggest.from} -> ${b.biggest.to} = ${b.biggest.word}; text ${b.text.length} chars: "${b.text}"; /card/brief.svg ${briefSvg.text.length}b, /card/brief.png ${briefPng.length}b, empty brief card -> no data yet, empty DB -> 503 unavailable`);
}

// ── v16: the coverage alarm on the daily diff (overlap < 90% of the smaller day: no gap) ──
{
  // the brief and /api/changes expose the SAME coverage object for the same two stored days
  const briefCov = await call('/api/daily-brief?fresh=1');
  const changesCov = await call('/api/changes');
  assert.equal(briefCov.res.status, 200);
  assert.equal(changesCov.res.status, 200);
  assert.ok(briefCov.body.coverage, 'the brief carries a coverage object');
  assert.deepEqual(briefCov.body.coverage, changesCov.body.coverage, 'the same coverage object on both routes');
  const cov = briefCov.body.coverage;
  for (const k of ['coverage', 'overlap', 'smaller_day', 'threshold', 'alarm', 'dropped', 'added', 'naming_rule']) {
    assert.ok(k in cov, `the coverage object carries ${k}`);
  }
  assert.equal(cov.threshold, 0.9, 'the threshold is 90%');
  assert.ok(cov.rule.includes('at least 90%'), 'the rule is stated in text');
  assert.ok(cov.naming_rule.includes('present in both stored days'), 'the naming rule is stated in text');
  assert.ok(Number.isFinite(cov.coverage) && cov.coverage >= 0.9, `the stored pair is a normal day: ${cov.coverage}`);
  assert.equal(cov.alarm, false, 'a normal pair is not alarmed');
  assert.ok(Number.isInteger(cov.dropped) && Number.isInteger(cov.added));
  // v16 (gohort's rule): both routes carry the gates, and a normal day has the aggregate shown
  for (const body of [briefCov.body, changesCov.body]) {
    assert.equal(body.gates.per_row, 'always', 'per-row naming is always on');
    assert.equal(body.gates.aggregate, true, 'the aggregate is shown at or above 90%');
    assert.equal(body.gates.state, 'shown');
    assert.equal(body.gates.naming_rule, cov.naming_rule, 'the gates carry the naming rule');
  }
  // the per-row gate: the headline names only a model present in both stored days
  const nameable = briefCov.body.nameable_models;
  assert.ok(Number.isInteger(nameable) && nameable >= 1, `nameable models counted: ${nameable}`);
  for (const slug of briefCov.body.named_models ?? []) {
    assert.ok((briefCov.body.directions_from ?? []).some((d) => d.slug === slug), `a named model ${slug} is a row-backed change`);
  }
  // the /changes page prints the coverage line and states the rule
  const chp16 = await call('/changes');
  assert.ok(chp16.text.includes('id="coverage"'), '/changes has the coverage line');
  assert.ok(chp16.text.includes(`Coverage: ${Math.round(cov.coverage * 100)}% (${cov.overlap} of ${cov.smaller_day} models matched, ${cov.dropped} dropped)`), '/changes prints the coverage numbers');
  assert.ok(chp16.text.includes('Gap is shown only when at least 90% of the smaller day'), '/changes states the rule');
  assert.ok(!chp16.text.includes('id="low-coverage"'), 'no alarm banner on a normal day');
  // a low-coverage pair (85% of the smaller day): alarm true, gap null on both routes and the page
  const lowDb = fakeD1();
  const lowEnv = { DB: lowDb };
  const lowToday = today;
  const lowYday = yday;
  const mkRows = (n, extra = 0, fresh = 0, price = 1) => [
    ...Array.from({ length: n }, (_, i) => ({ k: `m${i}`, s: `m-${i}`, v: [price, price * 2], o: [4, 8], a: null, x: null, f: 0 })),
    ...Array.from({ length: extra }, (_, i) => ({ k: `old${i}`, s: `old-${i}`, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 })),
    ...Array.from({ length: fresh }, (_, i) => ({ k: `new${i}`, s: `new-${i}`, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 })),
  ];
  lowDb.rows.set(lowYday, { day: lowYday, json: JSON.stringify({ day: lowYday, fetched_at: `${lowYday}T05:00:00.000Z`, rows: mkRows(85, 15, 0), diem: null, antseed: null, surplus: null }), created_at: `${lowYday}T05:00:00.000Z` });
  lowDb.rows.set(lowToday, { day: lowToday, json: JSON.stringify({ day: lowToday, fetched_at: `${lowToday}T05:00:00.000Z`, rows: mkRows(85, 0, 15, 0.5), diem: null, antseed: null, surplus: null }), created_at: `${lowToday}T05:00:00.000Z` });
  const w16 = (await import(`../worker/index.js?smoke=v16`)).default;
  const lowBrief = await (await w16.fetch(new Request('https://app-price-board.example/api/daily-brief?fresh=1'), lowEnv, {})).json();
  const lowChanges = await (await w16.fetch(new Request('https://app-price-board.example/api/changes'), lowEnv, {})).json();
  assert.deepEqual(lowBrief.coverage, lowChanges.coverage, 'the same coverage object on both routes (low)');
  assert.equal(lowBrief.coverage.coverage, 0.85);
  assert.equal(lowBrief.coverage.alarm, true);
  assert.equal(lowBrief.coverage.overlap, 85);
  assert.equal(lowBrief.coverage.smaller_day, 100);
  assert.equal(lowBrief.coverage.dropped, 15);
  assert.equal(lowBrief.coverage.added, 15);
  assert.equal(lowBrief.gaps.models_with_gap, null, 'the gap is suppressed on a low-coverage day: null, never 0');
  assert.equal(lowBrief.gaps.suppressed, true);
  assert.equal(lowBrief.gaps.reason, 'no gap: coverage 85% is below the 90% threshold');
  assert.equal(lowChanges.gap.models_with_gap, null);
  assert.equal(lowChanges.gap.suppressed, true);
  assert.equal(lowBrief.low_coverage, true);
  // v16 (gohort's rule): two gates in series — per-row presence always decides naming, the overlap
  // share gates only the aggregate (the day total, the by-venue split, the gap)
  for (const body of [lowBrief, lowChanges]) {
    assert.equal(body.gates.per_row, 'always', 'per-row naming is always on');
    assert.equal(body.gates.aggregate, false, 'the aggregate is gated off below 90%');
    assert.equal(body.gates.state, 'low_coverage');
    assert.ok(body.gates.naming_rule.includes('present in both stored days'), 'the naming rule rides on the payload');
  }
  assert.equal(lowBrief.counts.changes, null, 'the day total is null, never 0');
  assert.equal(lowBrief.counts.suppressed, true);
  assert.equal(lowChanges.counts.changes, null, 'the day total is null on /api/changes too');
  assert.equal(lowBrief.by_venue, null, 'no by-venue split on a low-coverage day');
  assert.deepEqual(lowBrief.named_models, ['m-0'], 'the one row-backed model is named, and only it');
  assert.ok(lowBrief.text.includes('85%'), lowBrief.text);
  assert.ok(lowBrief.text.includes('m-0'), `the row-backed move is named: ${lowBrief.text}`);
  assert.ok(lowBrief.headline.includes('m-0'), lowBrief.headline);
  assert.equal(/\b\d+ price changes?\b/i.test(`${lowBrief.text} ${lowBrief.headline}`), false, 'no day total claimed');
  assert.equal(/\bgaps?\b/i.test(`${lowBrief.text} ${lowBrief.headline}`), false, 'no gap claimed');
  assert.ok(/not reported/i.test(lowBrief.text), 'and says the day total is not reported');
  assert.deepEqual(lowBrief.post.direction_words, ['halved'], 'only the row-backed word may be posted');
  assert.equal(lowBrief.post.day_total, null, 'no day total is posted');
  const lowPage = await (await w16.fetch(new Request('https://app-price-board.example/changes'), lowEnv, {})).text();
  assert.ok(lowPage.includes('id="low-coverage"'), 'the /changes page shows the low-coverage banner');
  assert.ok(lowPage.includes('Coverage: 85% (85 of 100 models matched, 15 dropped)'), 'and the coverage line');
  assert.ok(lowPage.includes('no gap: coverage 85% is below the 90% threshold'), 'and names the suppressed gap');
  assert.ok(lowPage.includes('day total not reported'), 'and that the day total is not reported');
  assert.ok(lowPage.includes('id="changes-table"'), 'the row-backed moves stay listed');
  assert.ok(lowPage.includes('not reported'), 'the per-source counts say not reported, never 0');
  assert.ok(!/Gap: \d/.test(lowPage), 'no gap count printed on a low-coverage day');
  // an empty DB: the coverage is null (never 0%, never 100%) and there is no alarm claim
  const w16b = (await import(`../worker/index.js?smoke=v16b`)).default;
  const emptyPage = await (await w16b.fetch(new Request('https://app-price-board.example/changes'), { DB: fakeD1() }, {})).text();
  assert.ok(emptyPage.includes('Coverage: not measurable'), 'an unmeasurable coverage says so');
  assert.ok(!/Coverage: 100%/.test(emptyPage), 'never a 100% claim it cannot back');
  // the coverage rule and the naming rule are in llms.txt
  const ll16 = await call('/llms.txt');
  assert.ok(ll16.text.includes('coverage'), 'llms.txt documents the coverage alarm');
  assert.ok(ll16.text.includes('90%'), 'and the threshold');
  assert.ok(ll16.text.includes('present in both stored days'), 'and the per-row naming rule');
  console.log(`v16 coverage: ${cov.overlap} of ${cov.smaller_day} matched (${Math.round(cov.coverage * 100)}%, alarm ${cov.alarm}, dropped ${cov.dropped}, added ${cov.added}), same object on /api/daily-brief and /api/changes; gates per_row always / aggregate ${lowBrief.gates.aggregate}; a low-coverage pair (85%) suppresses the day total and the gap (null, never 0) and names only the row-backed move m-0; empty DB -> coverage null, never 0% or 100%`);
}

// v17: the multi-page research site — six new pages in the shared shell, the old routes untouched
{
  const navHrefs = ['/', '/prices', '/venues', '/diem', '/changes', '/stats', '/calculator', '/charts', '/api-docs', '/about'];
  const newPages = [['/prices', 'prices'], ['/venues', 'venues'], ['/diem', 'diem'], ['/charts', 'charts'], ['/api-docs', 'api'], ['/about', 'about']];
  for (const [path, key] of newPages) {
    const { res, text } = await call(path);
    assert.equal(res.status, 200, `${path} answers 200`);
    assert.ok(res.headers.get('content-type').includes('text/html'), `${path} is text/html`);
    for (const href of navHrefs) assert.ok(text.includes(`href="${href}"`), `${path} nav links ${href}`);
    assert.ok(text.includes(`href="${path}" aria-current="page"`), `${path} marks itself active`);
    assert.ok(text.includes('<a href="/">Overview</a>'), `${path} crumbs back to /`);
    assert.ok(!/NaN|undefined/.test(text), `${path} has no NaN or undefined`);
    assert.ok(!/<script[^>]+src=/.test(text), `${path} loads no external script`);
  }
  // the pre-v17 pages now carry the same nav
  for (const path of ['/stats', '/changes', '/calculator']) {
    const { text } = await call(path);
    for (const href of navHrefs) assert.ok(text.includes(`href="${href}"`), `${path} nav links ${href}`);
  }
  // /changes: page by default, the /api/changes JSON for a client that prefers application/json
  const chPage = await call('/changes');
  assert.ok(chPage.res.headers.get('content-type').includes('text/html'));
  const chJsonRes = await worker.fetch(new Request('https://app-price-board.example/changes', { headers: { accept: 'application/json' } }), env, {});
  assert.ok(chJsonRes.headers.get('content-type').includes('application/json'), '/changes with Accept: application/json is JSON');
  const chJson = await chJsonRes.json();
  const chApi = await call('/api/changes');
  assert.deepEqual(Object.keys(chJson).sort(), Object.keys(chApi.body).sort(), '/changes JSON is the /api/changes body');
  // the six pages are in the sitemap, the 404 list and llms.txt
  const sm17 = await call('/sitemap.xml');
  const nf17 = await call('/api/nope');
  const ll17 = await call('/llms.txt');
  for (const [path] of newPages) {
    assert.ok(sm17.text.includes(`<loc>https://app-price-board.example${path}</loc>`), `sitemap lists ${path}`);
    assert.ok(nf17.body.endpoints.includes(path), `the 404 endpoint list names ${path}`);
    assert.ok(ll17.text.includes(path), `llms.txt names ${path}`);
  }
  // each new page is a page view under its own name in /api/usage (top_paths is capped at 20 rows,
  // so this is checked on a fresh DB where the six pages are the only traffic)
  const w17u = (await import(`../worker/index.js?smoke=v17u`)).default;
  const env17u = { DB: fakeD1() };
  for (const [path] of newPages) await w17u.fetch(new Request('https://app-price-board.example' + path), env17u, {});
  await new Promise((r) => setTimeout(r, 80));
  const u17res = await w17u.fetch(new Request('https://app-price-board.example/api/usage?fresh=1'), env17u, {});
  const u17 = await u17res.json();
  const paths17 = Object.fromEntries(u17.today.top_paths.map((x) => [x.path, x.hits]));
  for (const [path] of newPages) assert.equal(paths17[path], 1, `${path} is counted as one page view under its own name`);
  assert.equal(u17.today.page_views, 6, 'six page views, no attribution row lost');
  console.log(`v17 site: 6 new pages (${newPages.map(([p]) => p).join(', ')}) in the shared shell with the 10-link nav, /stats + /changes + /calculator carry the same nav, /changes negotiates JSON for Accept: application/json (${Object.keys(chJson).length} keys, same as /api/changes), sitemap ${(sm17.text.match(/<loc>/g) || []).length} urls, llms.txt ${ll17.text.length}b`);
}

const page = await call('/');
assert.ok(page.text.includes('<h1>What AI inference costs, <em>on every venue.</em></h1>'), 'GET / is the v17 server-rendered landing page');
assert.ok(page.text.includes('class="navbar"') && page.text.includes('href="/" aria-current="page"'), 'the landing page is in the shared shell with Overview active');
assert.ok(!page.text.includes('on-chain.</em>') && !page.text.includes('id="api-list"'), 'the old static dashboard is gone');
console.log(`index: ${page.res.status} server-rendered landing page in the shared shell (no static index.html; ASSETS is never consulted for /)`);
console.log(fails ? `\n${fails} route(s) failed` : '\nall routes answered');
process.exitCode = fails ? 1 : 0;
