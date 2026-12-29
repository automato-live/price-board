// node scripts/shape.mjs — prints the live JSON shape of a matched row in /api/prices and the
// matched-list entry in /api/stats, from the worker booted against stubbed upstreams + in-memory D1.
// No network. Used to confirm the v9 freshness field names and the matched split.
//
//   node scripts/shape.mjs            # fresh reads (all sources fresh)
//   node scripts/shape.mjs stale      # Surplus live spot read fails, last good read served stale

import assert from 'node:assert/strict';

const mode = process.argv[2] === 'stale' ? 'stale' : 'fresh';

const VENICE = { data: [
  { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 }, cache_input: { usd: 0.25 } } } },
  { id: 'z-ai-glm-5-3', type: 'text', model_spec: { name: 'GLM 5.3', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
] };
const OPENROUTER = { data: [
  { id: 'google/gemini-4-carbon', name: 'Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
  { id: 'z-ai/glm-5.3', name: 'GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
] };
const ANTSEED = { data: { total: 1, listings: [
  { model: 'gemini-4-carbon', seller: 'HallPass', seller_name: 'HallPass', input_usd_per_m: 0.8, output_usd_per_m: 1.99, trusted: true, live: true },
] }, meta: { as_of_block: 1 } };
const ANTSEED_SUMMARY = { data: { active_users: { sellers: 108 }, windows: { '24h': { buyers: 444, settled_usd: '12323.80' } }, lifetime: { settles: 1327158 } }, meta: { as_of_ts: 1798435507 } };
const ANTSEED_SELLERS = { data: { total: 375, sellers: [
  { name: 'GesundAI', revenue_usd: '227781.38', revenue_24h_usd: '6703.33', revenue_7d_usd: '87972.57', models: 7, settles: 238262, reputation: 100, organic: true, verified: true, live: true },
] }, meta: { as_of_ts: 1798443910 } };
const SURPLUS_PRICES = { models: [
  { model: 'gemini-4-carbon', displayName: 'Google: Gemini 4 Carbon', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'gemini-4-carbon', pricing: { input: 5, output: 25 } }] },
  { model: 'z-ai-glm-5.3', displayName: 'Z.AI: GLM 5.3', providers: [{ provider: 'openrouter', providerName: 'OpenRouter', providerModelId: 'z-ai/glm-5.3', pricing: { input: 1.75, output: 5.5 } }] },
] };
const SURPLUS_MARKETS = { markets: [
  { model: 'gemini-4-carbon', best_trusted_input_per_1m: 4000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: 12, median_live_discount_pct: 5, num_sellers: 12, healthy_seller_count: 9 },
] };
const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

// minimal in-memory D1 (snapshots, price_index, diem_last, surplus_markets_last, cron_runs)
function fakeD1() {
  const rows = new Map(); const index = new Map(); const cronRuns = [];
  let diemLast = null; let surplusLast = null;
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) return rows.has(args[0]) ? { json: rows.get(args[0]).json } : null;
        if (/SELECT day FROM snapshots WHERE day = \?/.test(sql)) return rows.has(args[0]) ? { day: args[0] } : null;
        if (/FROM price_index WHERE day = \?/.test(sql)) return index.get(args[0]) ?? null;
        if (/FROM diem_last/.test(sql)) return diemLast;
        if (/FROM surplus_markets_last/.test(sql)) return surplusLast;
        if (/FROM cron_runs/.test(sql)) return cronRuns[cronRuns.length - 1] ?? null;
        return null;
      },
      async all() {
        if (/FROM snapshots/.test(sql)) return { results: [...rows.values()].map((r) => ({ day: r.day, json: r.json })) };
        if (/FROM price_index/.test(sql)) return { results: [...index.values()] };
        return { results: [] };
      },
      async run() {
        if (/INSERT OR IGNORE INTO snapshots/.test(sql) && !rows.has(args[0])) rows.set(args[0], { day: args[0], json: args[1] });
        if (/UPDATE snapshots SET json = \?/.test(sql) && rows.has(args[1])) rows.get(args[1]).json = args[0];
        if (/INSERT OR REPLACE INTO diem_last/.test(sql)) diemLast = { supply: args[0], staked: args[1], share_pct: args[2], read_at: args[3] };
        if (/INSERT OR REPLACE INTO surplus_markets_last/.test(sql)) surplusLast = { json: args[0], markets: args[1], read_at: args[2] };
        if (/INSERT INTO cron_runs/.test(sql)) cronRuns.push({ ran_at: args[0], day: args[1], ok: args[2] });
        if (/INSERT OR IGNORE INTO price_index/.test(sql)) { const day = args[0]; if (!index.has(day)) index.set(day, { day }); }
        return { success: true };
      },
    };
    return s;
  };
  return {
    rows, index, prepare: stmt,
    set surplusLast(v) { surplusLast = v; },
  };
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
  if (u.startsWith('https://api.surplusintelligence.ai/api/markets')) {
    if (mode === 'stale') return new Response('down', { status: 503 });
    return j(SURPLUS_MARKETS);
  }
  if (/base\.org|base-rpc|llamarpc|merkle\.io|drpc\.org/.test(u)) {
    const body = JSON.parse(init.body ?? '{}');
    const data = body?.params?.[0]?.data;
    return j({ jsonrpc: '2.0', id: 1, result: data === '0x18160ddd' ? DIEM_SUPPLY_HEX : DIEM_STAKED_HEX });
  }
  return new Response('down', { status: 503 });
};

const db = fakeD1();
// in stale mode, D1 holds a last good spot read from an hour ago, so it is served marked stale
if (mode === 'stale') {
  db.surplusLast = { json: JSON.stringify(SURPLUS_MARKETS), markets: 1, read_at: new Date(Date.now() - 3600 * 1000).toISOString() };
}
const env = { DB: db };
const worker = (await import('../worker/index.js?shape=' + mode)).default;
const call = async (path) => {
  const res = await worker.fetch(new Request('https://app-price-board.example' + path), env, {});
  const text = await res.text();
  let body = null; try { body = JSON.parse(text); } catch {}
  return { res, text, body };
};

const prices = (await call('/api/prices')).body;
const stats = (await call('/api/stats')).body;
const matched = prices.rows.filter((r) => r.matched && r.cheapest);

console.log(`\n=== ${mode} read ===`);
console.log('/api/prices top-level keys:', Object.keys(prices).join(', '));
console.log('counts.matched_total', prices.counts.matched_total,
  '· matched_all_fresh', prices.counts.matched_all_fresh,
  '· matched_with_stale_flagged', prices.counts.matched_with_stale_flagged);
console.log('matched_at', prices.matched_at);
console.log('read_at_by_source', JSON.stringify(prices.read_at_by_source, null, 2));
console.log('stale_by_source', JSON.stringify(prices.stale_by_source));
console.log('\nfirst matched row (freshness fields only):');
const r0 = matched[0];
const freshKeys = ['slug', 'name', 'matched', 'matched_at', 'matched_at_by_source', 'oldest_source',
  'oldest_source_read_at', 'oldest_source_age_at_match', 'oldest_source_age_at_match_hours',
  'stale_sources', 'stale_sources_detail', 'matched_all_fresh', 'freshness_label'];
console.log(JSON.stringify(Object.fromEntries(freshKeys.map((k) => [k, r0[k]])), null, 2));

console.log('\n/api/stats top-level matched fields:');
console.log(JSON.stringify({
  matched_rows: stats.matched_rows,
  matched_total: stats.matched_total,
  matched_all_fresh: stats.matched_all_fresh,
  matched_with_stale_flagged: stats.matched_with_stale_flagged,
  matched_freshness: stats.matched_freshness,
  matched_at: stats.matched_at,
  read_at_by_source: stats.read_at_by_source,
  stale_by_source: stats.stale_by_source,
  index_today_split: {
    matched: stats.index?.today?.matched,
    matched_total: stats.index?.today?.matched_total,
    matched_all_fresh: stats.index?.today?.matched_all_fresh,
    matched_with_stale_flagged: stats.index?.today?.matched_with_stale_flagged,
    matched_split_from: stats.index?.today?.matched_split_from,
  },
}, null, 2));
console.log('\n/api/stats matched_list[0]:');
console.log(JSON.stringify(stats.matched_list[0], null, 2));

// assertions: the split adds up and stale rows carry an age
assert.equal(stats.matched_total, stats.matched_all_fresh + stats.matched_with_stale_flagged, 'all_fresh + with_stale_flagged = total');
assert.equal(stats.matched_total, matched.length, 'matched_total = the matched priced rows');
if (mode === 'stale') {
  const staleRow = stats.matched_list.find((r) => r.stale_sources.length > 0);
  assert.ok(staleRow, 'a stale-flagged row exists in stale mode');
  assert.ok(staleRow.freshness_label && /stale, /.test(staleRow.freshness_label), 'the stale row carries its age: ' + staleRow.freshness_label);
  assert.ok(staleRow.stale_sources_detail[0].age_seconds > 0, 'and the age in seconds');
  assert.equal(staleRow.matched_all_fresh, false);
  console.log('\nstale row label:', staleRow.freshness_label, '· age_hours', staleRow.oldest_source_age_at_match_hours);
}
