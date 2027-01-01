// node test/usage.test.mjs — v12: /api/usage traffic measurement (D1 table request_log).
// Part 1: the pure helpers — day window, path grouping, referer host, UA class, the summary.
// Part 2: the worker through a fake D1 that implements request_log: a request is counted after
//         the response, an embed hit is counted apart from a page view, an MCP tool call is
//         counted per tool name, /api/usage reads the 14-day window, and a failed DB write (or
//         a failed read) never changes a response or a status code, and is unavailable, never 0.

import assert from 'node:assert/strict';
import {
  USAGE_WINDOW_DAYS, USAGE_CACHE_SECONDS, GROUP_FIELDS, COUNT_FIELDS,
  usageDayWindow, normalizePath, refererHost, uaClass, emptyDayCounts, summarizeUsage,
  MCP_ENTITY_CAP, entityToken, extractEntities, mcpCallEntities, parseEntityList,
  classifyMcpSessions, mcpSessionSummary, mcpSessionsLine, mcpSessionUnavailable, MCP_SESSION_DEFINITIONS,
} from '../worker/usage.js';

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

// ── Part 1: pure helpers ──

await test('usageDayWindow: n UTC days oldest first, ending on today (inclusive)', () => {
  assert.equal(USAGE_WINDOW_DAYS, 14);
  const w = usageDayWindow('2026-12-29', 14);
  assert.equal(w.length, 14);
  assert.equal(w[0], '2026-12-16');
  assert.equal(w[13], '2026-12-29');
  assert.deepEqual(w, [...w].sort(), 'oldest first');
  assert.deepEqual(usageDayWindow('2026-01-02', 3), ['2025-12-31', '2026-01-01', '2026-01-02'], 'crosses a year');
  assert.deepEqual(usageDayWindow('2026-03-01', 2), ['2026-02-28', '2026-03-01'], 'non-leap February');
  assert.deepEqual(usageDayWindow('nope', 3), [], 'an unreadable day has no window, never made-up dates');
  assert.equal(usageDayWindow('2026-12-29', 0).length, USAGE_WINDOW_DAYS, 'a bad n falls back to the window');
});

await test('normalizePath: page, api, mcp, card, badge, feed and unknown paths are grouped, and unknown paths collapse', () => {
  const n = (p) => normalizePath(p);
  assert.deepEqual(n('/'), { path: '/', path_group: 'page' });
  assert.deepEqual(n('/index.html'), { path: '/', path_group: 'page' });
  assert.deepEqual(n('/stats'), { path: '/stats', path_group: 'page' });
  assert.deepEqual(n('/changes/'), { path: '/changes', path_group: 'page' });
  assert.deepEqual(n('/calculator'), { path: '/calculator', path_group: 'page' });
  assert.deepEqual(n('/cards'), { path: '/cards', path_group: 'page' });
  // v17: each new page keeps its own name in top_paths and counts as a page view
  for (const pg of ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about']) {
    assert.deepEqual(n(pg), { path: pg, path_group: 'page' }, `${pg} is a page view under its own name`);
    assert.deepEqual(n(pg + '/'), { path: pg, path_group: 'page' }, `${pg}/ normalises to ${pg}`);
  }
  assert.deepEqual(n('/m/gemini-4-carbon'), { path: '/m/gemini-4-carbon', path_group: 'page' });
  assert.deepEqual(n('/model/Gemini-4-Carbon/'), { path: '/m/gemini-4-carbon', path_group: 'page' });
  assert.deepEqual(n('/m/not%20a%20slug'), { path: '/m/*', path_group: 'page' }, 'an unsafe slug collapses to a wildcard');
  assert.deepEqual(n('/api/prices'), { path: '/api/prices', path_group: 'api' });
  assert.deepEqual(n('/api/usage'), { path: '/api/usage', path_group: 'api' });
  assert.deepEqual(n('/api/some-scan-path'), { path: '/api/*', path_group: 'api' }, 'an unknown api path collapses');
  assert.deepEqual(n('/mcp'), { path: '/mcp', path_group: 'mcp' });
  assert.deepEqual(n('/feed.xml'), { path: '/feed.xml', path_group: 'feed' });
  assert.deepEqual(n('/llms.txt'), { path: '/llms.txt', path_group: 'llms' });
  assert.deepEqual(n('/sitemap.xml'), { path: '/sitemap.xml', path_group: 'sitemap' });
  // card and badge are counted apart from page views (embed and picture hits)
  assert.deepEqual(n('/card/overview.png'), { path: '/card/overview.png', path_group: 'card' });
  assert.deepEqual(n('/card/spread.svg'), { path: '/card/spread.svg', path_group: 'card' });
  assert.deepEqual(n('/badge/site.svg'), { path: '/badge/site.svg', path_group: 'badge' });
  assert.deepEqual(n('/badge/gemini-4-carbon.svg'), { path: '/badge/gemini-4-carbon.svg', path_group: 'badge' });
  assert.deepEqual(n('/badge/../../etc/passwd'), { path: 'other', path_group: 'other' }, 'a traversal path does not become a badge row');
  assert.deepEqual(n('/tool'), { path: '/tool', path_group: 'tool' });
  assert.deepEqual(n('/wp-login.php'), { path: 'other', path_group: 'other' });
  assert.deepEqual(n(''), { path: '/', path_group: 'page' });
  assert.deepEqual(n(null), { path: '/', path_group: 'page' });
  // every group maps to a payload field
  for (const g of ['page', 'api', 'mcp', 'card', 'badge', 'feed', 'llms', 'sitemap', 'tool', 'other']) {
    assert.ok(GROUP_FIELDS[g], `group ${g} has a payload field`);
    assert.ok(COUNT_FIELDS.includes(GROUP_FIELDS[g]), `${GROUP_FIELDS[g]} is a count field`);
  }
});

await test('refererHost: the host only, lowercased, empty when absent or unreadable', () => {
  assert.equal(refererHost('https://Farcaster.xyz/~/c/0x1'), 'farcaster.xyz');
  assert.equal(refererHost('https://x.com/automato/status/1?s=20'), 'x.com');
  assert.equal(refererHost('https://t.co/abc'), 't.co');
  assert.equal(refererHost('https://someblog.example:8443/post'), 'someblog.example');
  assert.equal(refererHost(''), '');
  assert.equal(refererHost(null), '');
  assert.equal(refererHost(undefined), '');
  assert.equal(refererHost('not a url'), '');
  assert.equal(refererHost('javascript:alert(1)'), '');
  assert.equal(refererHost('https://' + 'a'.repeat(90) + '.example/'), '', 'an over-long host is dropped');
});

await test('uaClass: preview, bot, agent, browser, none, other', () => {
  assert.equal(uaClass('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'), 'browser');
  assert.equal(uaClass('curl/8.4.0'), 'agent');
  assert.equal(uaClass('python-requests/2.31.0'), 'agent');
  assert.equal(uaClass('node'), 'agent');
  assert.equal(uaClass('undici'), 'agent');
  assert.equal(uaClass('okhttp/4.9'), 'agent');
  assert.equal(uaClass('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), 'bot');
  assert.equal(uaClass('Mozilla/5.0 (compatible; GPTBot/1.0)'), 'bot');
  assert.equal(uaClass('HeadlessChrome/120.0'), 'bot');
  assert.equal(uaClass('FarcasterBot/1.0 (+https://farcaster.xyz)'), 'preview');
  assert.equal(uaClass('Twitterbot/1.0'), 'preview');
  assert.equal(uaClass('facebookexternalhit/1.1'), 'preview');
  assert.equal(uaClass(''), 'none');
  assert.equal(uaClass(null), 'none');
  assert.equal(uaClass('SomeCustomClient/2'), 'other');
});

await test('summarizeUsage: every day of the window is present, recorded only when rows arrived, totals sum, embeds counted apart', () => {
  const today = '2026-12-29';
  const days = usageDayWindow(today, 14);
  const yday = days[12];
  const rows = {
    dayRows: [
      { day: today, path_group: 'page', hits: 5 },
      { day: today, path_group: 'api', hits: 7 },
      { day: today, path_group: 'mcp', hits: 3 },
      { day: today, path_group: 'mcp_tool', hits: 4 },
      { day: today, path_group: 'card', hits: 2 },
      { day: today, path_group: 'badge', hits: 6 },
      { day: today, path_group: 'feed', hits: 1 },
      { day: today, path_group: 'llms', hits: 2 },
      { day: today, path_group: 'sitemap', hits: 1 },
      { day: yday, path_group: 'page', hits: 10 },
      { day: '2026-12-01', path_group: 'page', hits: 99 }, // outside the window: ignored
    ],
    pathRows: [
      { path_group: 'api', path: '/api/prices', hits: 4 },
      { path_group: 'page', path: '/', hits: 3 },
      { path_group: 'page', path: '/calculator', hits: 2 },
      { path_group: 'api', path: '/api/*', hits: 0 }, // a zero row is dropped
    ],
    refererTodayRows: [{ referer_host: 't.co', hits: 2 }, { referer_host: '', hits: 9 }, { referer_host: 'farcaster.xyz', hits: 1 }],
    refererRangeRows: [{ referer_host: 'farcaster.xyz', hits: 4 }, { referer_host: 't.co', hits: 2 }],
    toolRows: [
      { tool: 'get_model_price', hits: 3, last_day: today },
      { tool: 'diem', hits: 1, last_day: yday },
      { tool: 'nope', hits: 0, last_day: today },
    ],
  };
  const s = summarizeUsage(rows, { today, days });
  assert.equal(s.days.length, 14);
  assert.equal(s.days[13].day, today);
  assert.equal(s.window_days, 14);
  assert.equal(s.days_recorded, 2, 'only the two days with rows are recorded');
  // today: page 5, api 7, mcp 3, card 2, badge 6, embed 8, feed 1, llms 2, sitemap 1; mcp_tool_calls is not a request
  const t = s.today;
  assert.equal(t.page_views, 5);
  assert.equal(t.api_calls, 7);
  assert.equal(t.mcp_calls, 3);
  assert.equal(t.card_hits, 2);
  assert.equal(t.badge_hits, 6);
  assert.equal(t.embed_hits, 8, 'embed hits = card + badge');
  assert.equal(t.feed_hits, 1);
  assert.equal(t.llms_hits, 2);
  assert.equal(t.sitemap_hits, 1);
  assert.equal(t.total, 5 + 7 + 3 + 2 + 6 + 1 + 2 + 1);
  assert.equal(t.recorded, true);
  // the tool calls are reported separately, never in the request total
  assert.equal(s.mcp_tool_calls.total, 4);
  assert.deepEqual(s.mcp_tool_calls.tools.map((x) => x.tool), ['get_model_price', 'diem'], 'zero rows dropped, sorted by calls');
  // the day outside the window is not in totals_14d
  assert.equal(s.totals_14d.page_views, 15);
  assert.equal(s.totals_14d.embed_hits, 8);
  assert.equal(s.totals_14d.total, t.total + 10);
  // a day with no rows is recorded:false, all zeros — not a measured zero
  const empty = s.days[0];
  assert.equal(empty.recorded, false);
  assert.equal(empty.total, 0);
  assert.equal(empty.page_views, 0);
  // top paths: sorted, zero dropped, capped at 20
  assert.deepEqual(s.today.top_paths.map((p) => p.path), ['/api/prices', '/', '/calculator']);
  // referers: host only, empty dropped
  assert.deepEqual(s.today.top_referers, [{ host: 't.co', hits: 2 }, { host: 'farcaster.xyz', hits: 1 }]);
  assert.deepEqual(s.top_referers_14d, [{ host: 'farcaster.xyz', hits: 4 }, { host: 't.co', hits: 2 }]);
  assert.ok(s.note.includes('recorded:false'), 'the payload says what recorded:false means');
});

await test('summarizeUsage: an empty read is all recorded:false with zero totals — never a crash', () => {
  const s = summarizeUsage(null, { today: '2026-12-29' });
  assert.equal(s.days.length, 14);
  assert.equal(s.days_recorded, 0);
  assert.equal(s.today.recorded, false);
  assert.equal(s.today.total, 0);
  assert.equal(s.totals_14d.total, 0);
  // v19: the two original fields are intact; by_client is empty and unattributed is 0
  // v22: sessions / calls are zero (no session called a tool), with the definitions and the line
  assert.equal(s.mcp_tool_calls.total, 0);
  assert.deepEqual(s.mcp_tool_calls.tools, []);
  assert.deepEqual(s.mcp_tool_calls.by_client, {});
  assert.equal(s.mcp_tool_calls.unattributed, 0);
  assert.deepEqual(
    { total: s.mcp_tool_calls.sessions.total, dependent: s.mcp_tool_calls.sessions.dependent, independent: s.mcp_tool_calls.sessions.independent, unknown: s.mcp_tool_calls.sessions.unknown, unattributed_calls: s.mcp_tool_calls.sessions.unattributed_calls },
    { total: 0, dependent: 0, independent: 0, unknown: 0, unattributed_calls: 0 },
  );
  assert.deepEqual(
    { total: s.mcp_tool_calls.calls.total, dependent: s.mcp_tool_calls.calls.dependent, independent: s.mcp_tool_calls.calls.independent, unknown: s.mcp_tool_calls.calls.unknown },
    { total: 0, dependent: 0, independent: 0, unknown: 0 },
  );
  assert.equal(s.mcp_tool_calls.sessions_line, 'no MCP session has called a tool in the last 14 days');
  assert.ok(s.mcp_tool_calls.definitions.dependent && s.mcp_tool_calls.definitions.independent && s.mcp_tool_calls.definitions.unknown && s.mcp_tool_calls.definitions.rule);
  assert.deepEqual(s.today.top_paths, []);
  assert.deepEqual(s.today.top_referers, []);
  for (const f of COUNT_FIELDS) assert.equal(s.totals_14d[f], 0, `totals_14d.${f} is 0 for an empty read`);
  assert.deepEqual(Object.keys(emptyDayCounts()).sort(), [...COUNT_FIELDS].sort());
});

// ── Part 2: the worker through a fake D1 (request_log + the rest of the board's tables) ──

const VENICE = { data: [{ id: 'gemini-4-carbon', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 } } } }] };
const OPENROUTER = { data: [{ id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.000020' } }] };
const ANTSEED = { data: [] };
const ANTSEED_SUMMARY = { data: { active_users: { sellers: 1 }, windows: { '24h': { buyers: 1, settled_usd: '1' } }, lifetime: { settles: 1 } }, meta: { as_of_ts: 1 } };
const ANTSEED_SELLERS = { data: { total: 0, sellers: [] }, meta: { as_of_ts: 1 } };
const SURPLUS_PRICES = { models: [] };
const SURPLUS_MARKETS = { markets: [] };
const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

function stubFetch() {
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
    if (/base\.org|publicnode|llamarpc|merkle|drpc/.test(u)) {
      const body = JSON.parse(init.body || '{}');
      const data = body?.params?.[0]?.data;
      return j({ jsonrpc: '2.0', id: 1, result: data === '0x18160ddd' ? DIEM_SUPPLY_HEX : DIEM_STAKED_HEX });
    }
    return new Response('down', { status: 503 });
  };
}

// A fake D1 with just what the board's routes and the usage log touch. `opts.requestLogFails` makes
// every request_log write throw; `opts.requestLogReadFails` makes the /api/usage reads throw.
function fakeD1(opts = {}) {
  const snaps = new Map();
  const index = new Map();
  const cronRuns = [];
  const reqLog = new Map();
  // v19: the MCP session table (session_id -> { client, day }), written by an initialize
  const sessions = new Map();
  // v22: the mcp_calls table (one row per tools/call with its entity tokens); mcpCallsReady flips
  // when the CREATE TABLE has run, like the real table (a read before the create throws)
  const mcpCalls = [];
  let mcpCallsReady = false;
  const indexCols = new Set(['day', 'median_gap_pct', 'avg_gap_pct', 'matched', 'free_rows', 'source_wins', 'cheapest_blend_usd', 'median_cheapest_usd', 'diem_staked', 'total_models', 'created_at', 'updated_at', 'spot_ok', 'surplus_markets', 'surplus_spot_matched']);
  const listCols = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const checkCols = (cols) => { for (const c of cols) if (!indexCols.has(c)) throw new Error(`no such column: ${c}`); };
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) return snaps.has(args[0]) ? { json: snaps.get(args[0]).json } : null;
        if (/SELECT day FROM snapshots WHERE day = \?/.test(sql)) return snaps.has(args[0]) ? { day: args[0] } : null;
        if (/^SELECT (.+) FROM price_index WHERE day = \?$/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          return index.has(args[0]) ? index.get(args[0]) : null;
        }
        if (/SELECT supply, staked, share_pct, read_at FROM diem_last/.test(sql)) return null;
        if (/SELECT json, markets, read_at FROM surplus_markets_last/.test(sql)) return null;
        if (/SELECT ran_at, day, ok, note FROM cron_runs ORDER BY id DESC LIMIT 1/.test(sql)) return cronRuns[cronRuns.length - 1] ?? null;
        if (/^SELECT client FROM mcp_sessions WHERE session_id = \?$/.test(sql)) return sessions.has(args[0]) ? { client: sessions.get(args[0]).client } : null;
        return null;
      },
      async all() {
        if (/SELECT day, json FROM snapshots ORDER BY day DESC LIMIT \?/.test(sql)) {
          const list = [...snaps.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 60);
          return { results: list };
        }
        if (/^SELECT (.+) FROM price_index/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          return { results: [...index.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 60) };
        }
        if (opts.requestLogReadFails) throw new Error('D1 read failed');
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
        // v47: the same per-tool count for one UTC day (the query /api/usage runs for today)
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
        // v22: the per-call entity rows and the session ids the conversation-vs-list split reads
        if (/^SELECT id, day, ts, session_id, client, tool, arg_entities, result_entities, result_ok FROM mcp_calls/.test(sql)) {
          if (opts.mcpCallsReadFails) throw new Error('mcp_calls unreadable');
          if (!mcpCallsReady) throw new Error('no such table: mcp_calls');
          const [from, to] = args;
          return { results: mcpCalls.filter((r) => r.day >= from && r.day <= to).sort((a, b) => a.id - b.id).slice(0, 5000) };
        }
        if (/^SELECT session_id, day, client FROM mcp_sessions WHERE day >= \? AND day <= \?/.test(sql)) {
          const [from, to] = args;
          return { results: [...sessions.entries()].filter(([, s]) => s.day >= from && s.day <= to).map(([session_id, s]) => ({ session_id, day: s.day, client: s.client })) };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT OR IGNORE INTO snapshots/.test(sql)) { if (!snaps.has(args[0])) snaps.set(args[0], { day: args[0], json: args[1], created_at: args[2] }); }
        if (/UPDATE snapshots SET json = \? WHERE day = \?/.test(sql)) { if (snaps.has(args[1])) snaps.get(args[1]).json = args[0]; }
        if (/ALTER TABLE price_index ADD COLUMN (\w+)/.test(sql)) { indexCols.add(sql.match(/ADD COLUMN (\w+)/)[1]); return { success: true }; }
        if (/CREATE TABLE IF NOT EXISTS price_index/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS cron_runs/.test(sql)) return { success: true };
        if (/CREATE TABLE IF NOT EXISTS request_log/.test(sql)) { if (opts.requestLogFails) throw new Error('no such table'); return { success: true }; }
        if (/CREATE TABLE IF NOT EXISTS mcp_sessions/.test(sql)) { if (opts.sessionFails) throw new Error('no such table'); return { success: true }; }
        // v22: the mcp_calls table (its create is retried after a failure, like mcp_sessions)
        if (/CREATE TABLE IF NOT EXISTS mcp_calls/.test(sql)) {
          if (opts.mcpCallsDdlFails > 0) { opts.mcpCallsDdlFails--; throw new Error('mcp_calls DDL failed (transient)'); }
          if (opts.mcpCallsFails) throw new Error('mcp_calls unavailable');
          mcpCallsReady = true;
          return { success: true };
        }
        if (/CREATE INDEX IF NOT EXISTS mcp_calls_session/.test(sql)) { if (opts.mcpCallsFails) throw new Error('mcp_calls unavailable'); return { success: true }; }
        if (/INSERT INTO mcp_calls \(day, ts, session_id, client, tool, arg_entities, result_entities, result_ok\) VALUES/.test(sql)) {
          if (opts.mcpCallsFails) throw new Error('mcp_calls write failed');
          if (!mcpCallsReady) throw new Error('no such table: mcp_calls');
          const [day, ts, session_id, client, tool, arg_entities, result_entities, result_ok] = args;
          mcpCalls.push({ id: mcpCalls.length + 1, day, ts, session_id, client, tool, arg_entities, result_entities, result_ok });
          return { success: true };
        }
        if (/INSERT INTO mcp_sessions \(session_id, day, client, created_at, updated_at\) VALUES/.test(sql)) {
          if (opts.sessionFails) throw new Error('mcp_sessions write failed');
          const [session_id, day, client] = args;
          sessions.set(session_id, { day, client });
          return { success: true };
        }
        if (/INSERT INTO cron_runs/.test(sql)) { cronRuns.push({ ran_at: args[0], day: args[1], ok: args[2], note: args[3] }); return { success: true }; }
        if (/INSERT INTO request_log \(day, path_group, path, referer_host, ua_class, hits, updated_at\) VALUES/.test(sql)) {
          if (opts.requestLogFails) throw new Error('request_log write failed');
          const [day, path_group, path, referer_host, ua_class, hits] = args;
          const key = `${day}|${path_group}|${path}|${referer_host}|${ua_class}`;
          const cur = reqLog.get(key);
          if (cur) cur.hits += hits;
          else reqLog.set(key, { day, path_group, path, referer_host, ua_class, hits });
          return { success: true };
        }
        const ins = /^INSERT OR IGNORE INTO price_index \((.+)\) VALUES \(/.exec(sql);
        if (ins) {
          const cols = listCols(ins[1]);
          checkCols(cols);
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
  return {
    reqLog, sessions, mcpCalls, prepare: stmt,
    async batch(stmts) {
      if (opts.requestLogFails) throw new Error('batch failed');
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?u=${++seq}`)).default;

const call = async (worker, env, path, headers = {}) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + path, { headers }), env, { waitUntil: (p) => { waits.push(p); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  await Promise.all(waits);
  return { res, text, body, waits };
};

await test('worker: a request is counted into request_log after the response via ctx.waitUntil, never on the response path', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const r = await call(worker, env, '/api/prices');
  assert.equal(r.res.status, 200);
  assert.ok(r.waits.length >= 1, 'the flush was scheduled with ctx.waitUntil');
  const rows = [...env.DB.reqLog.values()];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, '/api/prices');
  assert.equal(rows[0].path_group, 'api');
  assert.equal(rows[0].hits, 1);
  assert.equal(rows[0].ua_class, 'none', 'no user-agent header -> none');
  // the same path twice is ONE row with hits = 2 (the upsert keeps writes small)
  await call(worker, env, '/api/prices');
  const rows2 = [...env.DB.reqLog.values()];
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].hits, 2);
});

await test('worker: card and badge hits are counted apart from page views; the referer host is kept, the path is not', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  await call(worker, env, '/card/overview.png', { referer: 'https://farcaster.xyz/~/c/0xabc', 'user-agent': 'Mozilla/5.0 Chrome/120' });
  await call(worker, env, '/badge/site.svg', { referer: 'https://github.com/automato-live/awesome-x402-apis', 'user-agent': 'Mozilla/5.0 Chrome/120' });
  await call(worker, env, '/', { 'user-agent': 'Mozilla/5.0 Chrome/120' });
  const rows = [...env.DB.reqLog.values()];
  const card = rows.find((r) => r.path === '/card/overview.png');
  const badge = rows.find((r) => r.path === '/badge/site.svg');
  const page = rows.find((r) => r.path === '/');
  assert.equal(card.path_group, 'card');
  assert.equal(card.referer_host, 'farcaster.xyz');
  assert.equal(card.ua_class, 'browser');
  assert.equal(badge.path_group, 'badge');
  assert.equal(badge.referer_host, 'github.com');
  assert.equal(page.path_group, 'page');
  assert.equal(page.referer_host, '');
  // the referer path (a per-cast hash, a per-visitor id) is never stored
  assert.ok(!rows.some((r) => String(r.referer_host).includes('/')));
  const u = await call(worker, env, '/api/usage');
  assert.equal(u.res.status, 200);
  // the read is taken before this request's own hit is counted (it is recorded after the response)
  assert.equal(u.body.today.page_views, 1, '/ (the /api/usage call itself is counted after it answers)');
  assert.equal(u.body.today.api_calls, 0);
  assert.equal(u.body.today.card_hits, 1);
  assert.equal(u.body.today.badge_hits, 1);
  assert.equal(u.body.today.embed_hits, 2, 'embed hits = card + badge');
  assert.equal(u.body.today.recorded, true);
  assert.deepEqual(u.body.today.top_referers, [{ host: 'farcaster.xyz', hits: 1 }, { host: 'github.com', hits: 1 }]);
  assert.equal(u.body.days.length, 14);
  assert.equal(u.body.days[13].day, new Date().toISOString().slice(0, 10));
});

await test('worker: an MCP tools/call is counted per tool name, and is not an extra request', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const post = async (body) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } });
    await res.text();
    await Promise.all(waits);
    return res;
  };
  await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } });
  await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } });
  await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem', arguments: {} } });
  await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  const u = await call(worker, env, '/api/usage');
  assert.equal(u.res.status, 200);
  // v14: every tools/call in the body is attributed by name; an unknown name is counted as 'invalid'
  // (never dropped: a zero is only a zero when the read says so)
  assert.equal(u.body.mcp_tool_calls.total, 4, 'two get_model_price + one diem + one unknown tool as invalid');
  const tools = Object.fromEntries(u.body.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]));
  assert.deepEqual(tools, { get_model_price: 2, diem: 1, invalid: 1 });
  assert.equal(u.body.today.mcp_calls, 4, '4 POST /mcp requests (the unknown tool is still a request)');
  assert.equal(u.body.today.total, 4, 'tool calls are not counted as extra requests');
  assert.ok(u.body.mcp_tool_calls.tools.every((t) => t.last_day === new Date().toISOString().slice(0, 10)));
  // v14: the JSON-RPC methods and the clients that named themselves
  const methods = Object.fromEntries(u.body.mcp_methods.methods.map((m) => [m.method, m.calls]));
  assert.deepEqual(methods, { 'tools/call': 4 }, 'each tools/call message counted once by method');
  assert.deepEqual(u.body.mcp_clients, { total: 0, clients: [] }, 'no initialize: no client name, and no made-up one');
  assert.equal(u.body.today.total, 4, 'attribution rows are never extra requests');
});

await test('worker: a failed DB write never changes a response or a status code, and the usage read is unavailable, never 0', async () => {
  stubFetch();
  const worker = await freshWorker();
  const envFail = { DB: fakeD1({ requestLogFails: true }) };
  const ok = await call(worker, envFail, '/api/prices');
  assert.equal(ok.res.status, 200, 'a 200 stays a 200 when request_log writes throw');
  assert.ok(ok.body.rows, 'the payload is intact');
  const stats = await call(worker, envFail, '/stats');
  assert.equal(stats.res.status, 200, '/stats still answers 200 when request_log writes throw');
  const notFound = await call(worker, envFail, '/api/nope');
  assert.equal(notFound.res.status, 404, 'a 404 stays a 404');
  const mcp = await worker.fetch(new Request('https://app-price-board.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } }) }), envFail, { waitUntil: (p) => p });
  assert.equal(mcp.status, 200, 'the MCP route still answers 200');
  await mcp.text();
  // the usage read on a DB whose request_log reads throw: 503 unavailable, never a page of zeros
  const worker2 = await freshWorker();
  const envReadFail = { DB: fakeD1({ requestLogReadFails: true }) };
  const u = await call(worker2, envReadFail, '/api/usage');
  assert.equal(u.res.status, 503, 'a failed request_log read is 503');
  assert.equal(u.body.unavailable, true);
  assert.ok(!('days' in u.body), 'no days array with fake zeros');
  assert.ok(String(u.body.note).includes('never a page of zeros'));
});

await test('worker: /api/usage is cached 10 minutes, ?fresh=1 bypasses the cache, and the response says which', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  await call(worker, env, '/api/prices');
  const a = await call(worker, env, '/api/usage');
  assert.equal(a.res.status, 200);
  assert.equal(a.body.cached, false);
  assert.equal(a.body.cache_seconds, USAGE_CACHE_SECONDS);
  assert.ok(a.res.headers.get('cache-control').includes(`max-age=${USAGE_CACHE_SECONDS}`));
  assert.equal(a.body.today.api_calls, 1);
  // a new request lands in request_log, but the cached payload is served unchanged
  await call(worker, env, '/api/prices');
  const b = await call(worker, env, '/api/usage');
  assert.equal(b.body.cached, true);
  assert.equal(b.body.today.api_calls, 1, 'the cached payload is the one from the first read');
  // ?fresh=1 reads the log again: two /api/prices calls and the two earlier /api/usage reads
  // (the cached one included — it is a request too; this one is counted after it answers)
  const c = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(c.body.cached, false);
  assert.equal(c.body.today.api_calls, 4, JSON.stringify(c.body.today));
  assert.ok(c.body.today.top_paths.some((p) => p.path === '/api/prices' && p.hits === 2), 'top paths today name the busiest path');
  assert.ok(c.body.today.top_paths.some((p) => p.path === '/api/usage' && p.hits === 2), 'both earlier /api/usage reads are counted');
});

await test('worker: an OPTIONS preflight is not counted, and an unknown path collapses to one other row', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const opt = await worker.fetch(new Request('https://app-price-board.example/mcp', { method: 'OPTIONS' }), env, { waitUntil: (p) => p });
  assert.equal(opt.status, 204);
  assert.equal(env.DB.reqLog.size, 0, 'a preflight is not a visit');
  await call(worker, env, '/wp-login.php');
  await call(worker, env, '/some-other-scan');
  const rows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'other');
  assert.equal(rows.length, 1, 'two unknown paths share one other row');
  assert.equal(rows[0].path, 'other');
  assert.equal(rows[0].hits, 2);
});

await test('worker: /api/usage is named in llms.txt, the 404 endpoint list and the board API list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const llms = await call(worker, env, '/llms.txt');
  assert.ok(llms.text.includes('/api/usage'), 'llms.txt names /api/usage');
  assert.ok(llms.text.includes('request_log'), 'llms.txt says where the counts come from');
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/api/usage'), 'the 404 endpoint list names /api/usage');
  const landing = await call(worker, env, '/');
  assert.ok(landing.text.includes('/api/usage'), 'the landing page names /api/usage');
});

// ── Part 3: v14 — per-tool attribution, JSON-RPC methods and client names ──

await test('v14: summarizeUsage reports mcp_methods and mcp_clients, and none of them count as requests', () => {
  const today = '2026-12-29';
  const days = usageDayWindow(today, 14);
  const s = summarizeUsage({
    dayRows: [
      { day: today, path_group: 'mcp', hits: 2 },
      { day: today, path_group: 'mcp_tool', hits: 5 },
      { day: today, path_group: 'mcp_method', hits: 7 },
      { day: today, path_group: 'mcp_client', hits: 2 },
    ],
    toolRows: [{ tool: 'diem', hits: 3, last_day: today }, { tool: 'invalid', hits: 2, last_day: today }],
    methodRows: [{ method: 'tools/call', hits: 5, last_day: today }, { method: 'initialize', hits: 2, last_day: today }],
    clientRows: [{ client: 'claude-ai', hits: 2, last_day: today }],
  }, { today, days });
  assert.equal(s.today.mcp_calls, 2, 'the request total is the POSTs only');
  assert.equal(s.today.total, 2, 'attribution rows (tool/method/client) are never requests');
  assert.equal(s.mcp_tool_calls.total, 5);
  assert.deepEqual(s.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]), [['diem', 3], ['invalid', 2]]);
  assert.equal(s.mcp_methods.total, 7);
  assert.deepEqual(s.mcp_methods.methods.map((m) => [m.method, m.calls]), [['tools/call', 5], ['initialize', 2]]);
  assert.equal(s.mcp_clients.total, 2);
  assert.deepEqual(s.mcp_clients.clients, [{ client: 'claude-ai', calls: 2, last_day: today }]);
  assert.equal(s.today.recorded, true);
  // an empty read: both new blocks are empty, never a made-up client
  const e = summarizeUsage(null, { today });
  assert.deepEqual(e.mcp_methods, { total: 0, methods: [] });
  assert.deepEqual(e.mcp_clients, { total: 0, clients: [] });
});

await test('v14: an unknown path group of attribution kind never leaks into the request totals', () => {
  const today = '2026-12-29';
  const days = usageDayWindow(today, 14);
  // only attribution rows arrived (no mcp request row): the day is recorded, the request total is 0
  const s = summarizeUsage({ dayRows: [{ day: today, path_group: 'mcp_method', hits: 3 }] }, { today, days });
  assert.equal(s.today.total, 0);
  assert.equal(s.today.mcp_calls, 0);
  assert.equal(s.today.recorded, true, 'attribution rows mean the day was recorded');
});

await test('v14 worker: tools/call per tool, invalid names, JSON-RPC methods and the client name are all recorded', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const post = async (body) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } });
    await res.text();
    await Promise.all(waits);
    return res;
  };
  // a real client handshake: initialize names the client, then tools/list, then two tools/call
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude AI', version: '1.0' } } });
  await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem', arguments: {} } });
  await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 1 } } });
  // a batch of two tools/call + a notification: both tools counted, the notification is a method
  await post([
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'price_index', arguments: {} } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'price_changes', arguments: {} } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]);
  // a bad name, a non-string name and a probe method: all attributed honestly
  await post({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  await post({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 42, arguments: {} } });
  await post({ jsonrpc: '2.0', id: 9, method: 'resources/list' });
  // a body that is not JSON at all: the request is still counted as /mcp, no tool/method rows
  const raw = await worker.fetch(new Request('https://app-price-board.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":' }), env, { waitUntil: (p) => p });
  assert.equal(raw.status, 400, 'malformed JSON is still a 400');
  await raw.text();
  await new Promise((r) => setTimeout(r, 30));
  const u = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u.res.status, 200);
  const tools = Object.fromEntries(u.body.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]));
  assert.deepEqual(tools, { diem: 1, cheapest_models: 1, price_index: 1, price_changes: 1, invalid: 2 }, 'every tools/call attributed; a bad or non-string name is invalid');
  assert.equal(u.body.mcp_tool_calls.total, 6);
  const methods = Object.fromEntries(u.body.mcp_methods.methods.map((m) => [m.method, m.calls]));
  assert.deepEqual(methods, { 'tools/call': 6, initialize: 1, 'tools/list': 1, 'notifications/initialized': 1, other: 1 }, 'six tools/call messages (one per call, batch included); the probe method collapses to other');
  assert.deepEqual(u.body.mcp_clients.clients.map((c) => [c.client, c.calls]), [['claude-ai', 1]], 'the client name is lowercased into a safe label');
  assert.equal(u.body.today.mcp_calls, 9, '9 POST /mcp requests (the bad JSON one too)');
  assert.equal(u.body.today.total, 9, 'tool, method and client rows are not extra requests');
});

await test('v14 worker: a client name with odd characters is reduced to a safe label, and never stored raw', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: '  My  Client/1.2 (weird;chars)!! ' } } }),
  }), env, { waitUntil: (p) => p });
  await res.text();
  await new Promise((r) => setTimeout(r, 30));
  const rows = [...env.DB.reqLog.values()].filter((r) => r.path_group === 'mcp_client');
  assert.equal(rows.length, 1);
  assert.ok(/^[a-z0-9._-]+$/.test(rows[0].path), `the client label is safe: ${rows[0].path}`);
  assert.ok(rows[0].path.length <= 40);
  assert.ok(rows[0].path.startsWith('my-client-1.2'), rows[0].path);
});

await test('v14 worker: a failed request_log write still leaves the MCP response and status untouched', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1({ requestLogFails: true }) };
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } }),
  }), env, { waitUntil: (p) => { waits.push(p); } });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.jsonrpc, '2.0');
  assert.ok(j.result && Array.isArray(j.result.content), 'the tools/call result is intact');
  await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
});

await test('v14: the server card paths are grouped as other, not as a page view or an API call', () => {
  for (const p of ['/.well-known/mcp.json', '/.well-known/mcp/server-card.json']) {
    const g = normalizePath(p);
    assert.equal(g.path, p, `${p} keeps its own path`);
    assert.equal(g.path_group, 'other', `${p} is not a page view`);
  }
});

// ── Part 4: v19 — per-client attribution (mcp_tool_calls.by_client) ──

await test('v19: summarizeUsage adds mcp_tool_calls.by_client (client -> {tool -> calls}) and keeps every existing field', () => {
  const today = '2026-12-29';
  const days = usageDayWindow(today, 14);
  const s = summarizeUsage({
    dayRows: [{ day: today, path_group: 'mcp', hits: 4 }, { day: today, path_group: 'mcp_tool', hits: 6 }],
    toolRows: [{ tool: 'diem', hits: 4, last_day: today }, { tool: 'price_index', hits: 2, last_day: today }],
    methodRows: [{ method: 'tools/call', hits: 6, last_day: today }],
    clientRows: [{ client: 'claude-code', hits: 1, last_day: today }],
    byClientRows: [
      { client: 'claude-code', tool: 'diem', hits: 3, last_day: today },
      { client: 'claude-code', tool: 'price_index', hits: 1, last_day: today },
      { client: 'unattributed', tool: 'diem', hits: 1, last_day: today },
      { client: 'cursor', tool: 'price_index', hits: 1, last_day: today },
      { client: 'cursor', tool: 'diem', hits: 0, last_day: today }, // a zero row is dropped
    ],
  }, { today, days });
  // every v14 field is intact
  assert.equal(s.mcp_tool_calls.total, 6);
  assert.deepEqual(s.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]), [['diem', 4], ['price_index', 2]]);
  assert.deepEqual(s.mcp_methods.methods, [{ method: 'tools/call', calls: 6, last_day: today }]);
  assert.deepEqual(s.mcp_clients.clients, [{ client: 'claude-code', calls: 1, last_day: today }]);
  // the new by_client: clients sorted by total calls, tools sorted by calls, zero rows dropped
  assert.deepEqual(s.mcp_tool_calls.by_client, {
    'claude-code': { diem: 3, price_index: 1 },
    cursor: { price_index: 1 },
    unattributed: { diem: 1 },
  });
  assert.equal(s.mcp_tool_calls.unattributed, 1, 'unattributed is the count of sessionless calls');
  // by_client sums to the same total as tools: attribution never loses or invents a call
  const byClientTotal = Object.values(s.mcp_tool_calls.by_client).reduce((sum, tools) => sum + Object.values(tools).reduce((a, b) => a + b, 0), 0);
  assert.equal(byClientTotal, s.mcp_tool_calls.total);
  // attribution rows still never count as requests
  assert.equal(s.today.mcp_calls, 4);
  assert.equal(s.today.total, 4);
});

await test('v19: an empty read has by_client {} and unattributed 0; a read with no byClientRows keeps the old shape', () => {
  const today = '2026-12-29';
  const e = summarizeUsage(null, { today });
  assert.deepEqual(e.mcp_tool_calls.by_client, {});
  assert.equal(e.mcp_tool_calls.unattributed, 0);
  assert.deepEqual(e.mcp_tool_calls.tools, []);
  assert.equal(e.mcp_tool_calls.total, 0);
  // a v14-shaped input (no byClientRows at all) is still valid and adds nothing made up
  const old = summarizeUsage({ toolRows: [{ tool: 'diem', hits: 2, last_day: today }] }, { today });
  assert.equal(old.mcp_tool_calls.total, 2);
  assert.deepEqual(old.mcp_tool_calls.by_client, {});
  assert.equal(old.mcp_tool_calls.unattributed, 0);
  // a row with no client label lands under 'unattributed', never under '' or a guessed name
  const noLabel = summarizeUsage({ byClientRows: [{ client: '', tool: 'diem', hits: 2, last_day: today }, { client: '   ', tool: 'diem', hits: 1, last_day: today }] }, { today });
  assert.deepEqual(noLabel.mcp_tool_calls.by_client, { unattributed: { diem: 3 } });
  assert.equal(noLabel.mcp_tool_calls.unattributed, 3);
});

await test('v19 worker: an initialize + tools/call through the session header lands in /api/usage mcp_tool_calls.by_client', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const postH = async (body, headers = {}) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } });
    await res.text();
    await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
    return res;
  };
  // client A: initialize, then two tools/call on its session
  const initA = await postH({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude Code', version: '2' } } });
  const sidA = initA.headers.get('mcp-session-id');
  assert.ok(sidA, 'client A got a session id');
  await postH({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sidA });
  await postH({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sidA });
  await postH({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'price_index', arguments: {} } }, { 'mcp-session-id': sidA });
  // client B: its own session, one tools/call
  const initB = await postH({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Cursor', version: '1' } } });
  const sidB = initB.headers.get('mcp-session-id');
  assert.notEqual(sidA, sidB);
  await postH({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 1 } } }, { 'mcp-session-id': sidB });
  // a client that never initialized (no session header): unattributed, never guessed
  await postH({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'diem', arguments: {} } });
  const u = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u.res.status, 200);
  // the existing fields are unchanged
  const tools = Object.fromEntries(u.body.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]));
  assert.deepEqual(tools, { diem: 3, price_index: 1, cheapest_models: 1 });
  assert.equal(u.body.mcp_tool_calls.total, 5);
  assert.deepEqual(u.body.mcp_clients.clients.map((c) => [c.client, c.calls]), [['claude-code', 1], ['cursor', 1]]);
  // the new field: client -> tool -> calls
  assert.deepEqual(u.body.mcp_tool_calls.by_client, {
    'claude-code': { diem: 2, price_index: 1 },
    cursor: { cheapest_models: 1 },
    unattributed: { diem: 1 },
  });
  assert.equal(u.body.mcp_tool_calls.unattributed, 1);
  // attribution rows still never count as requests: 7 POST /mcp in total (2 init + 5 calls)
  assert.equal(u.body.today.mcp_calls, 7);
  assert.equal(u.body.today.total, 7);
});

await test('v19 worker: two clients calling the same tool are counted apart, and a session lookup that fails is unattributed', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const postH = async (body, headers = {}) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } });
    await res.text();
    await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
    return res;
  };
  const a = (await postH({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Alpha', version: '1' } } })).headers.get('mcp-session-id');
  const b = (await postH({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Beta', version: '1' } } })).headers.get('mcp-session-id');
  for (const sid of [a, a, a, b]) await postH({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'diem', arguments: {} } }, { 'mcp-session-id': sid });
  const u = await call(worker, env, '/api/usage?fresh=1');
  assert.deepEqual(u.body.mcp_tool_calls.by_client, { alpha: { diem: 3 }, beta: { diem: 1 } });
  assert.equal(u.body.mcp_tool_calls.unattributed, 0, 'nothing was unattributed when every session was known');
  assert.equal(Object.fromEntries(u.body.mcp_tool_calls.tools.map((t) => [t.tool, t.calls])).diem, 4, 'the per-tool count is unchanged by the split');
  // a store that cannot be read: the call is unattributed, the response is a normal 200 result
  const envReadFail = { DB: fakeD1({ sessionReadFails: true }) };
  const w2 = await freshWorker();
  const r = await w2.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'mcp-session-id': 's00000000000000000000000000000000' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } }),
  }), envReadFail, { waitUntil: (p) => p });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.result && Array.isArray(j.result.content), 'the tools/call result is intact when the session store fails');
  const rows = [...envReadFail.DB.reqLog.values()].filter((x) => x.path_group === 'mcp_tool');
  assert.ok(rows.length >= 1 && rows.every((x) => x.ua_class === 'unattributed'), 'a failed lookup is unattributed, never guessed');
});

// ── v22: conversation vs list — did a client ever use what a tools/call returned? ──

await test('v22 entityToken / extractEntities: slug-shaped tokens only, no free text, a JSON content block is walked, preferred keys first, capped at 40', () => {
  assert.equal(entityToken('gemini-4-carbon'), 'gemini-4-carbon');
  assert.equal(entityToken('  Venice  '), 'venice', 'lowercased and trimmed');
  assert.equal(entityToken('anthropic/claude-opus-4.5'), 'anthropic/claude-opus-4.5');
  assert.equal(entityToken('surplus-spot'), 'surplus-spot');
  assert.equal(entityToken('Gemini 4 Carbon'), '', 'a display name with a space is not an entity');
  assert.equal(entityToken('2026-12-31'), '', 'a date is not an entity');
  assert.equal(entityToken('2026-12-31T00:00:00.000Z'), '', 'a timestamp is not an entity');
  assert.equal(entityToken('https://openrouter.ai/models/x'), '', 'a URL is not an entity');
  assert.equal(entityToken('0x67b3dd7fa57811a07d19898926f8c11adfdae0d8'), '', 'a hex address is not an entity');
  assert.equal(entityToken('note'), '', 'a field name is not an entity');
  assert.equal(entityToken('12345'), '', 'digits only are not an entity');
  assert.equal(entityToken('ab'), '', 'too short');
  assert.equal(entityToken('a'.repeat(61)), '', 'too long');
  assert.equal(entityToken(5), '', 'a non-string is not an entity');
  // preferred keys first: the slug before the URL and the display name, the source before the note
  const payload = {
    fetched_at: '2026-12-31T00:00:00.000Z',
    note: 'matched models ranked by cheapest price',
    models: [{ url: 'https://openrouter.ai/models/x', name: 'Gemini 4 Carbon', slug: 'gemini-4-carbon', source: 'openrouter' }],
  };
  assert.deepEqual(extractEntities(payload), ['gemini-4-carbon', 'openrouter']);
  // an MCP content block (the payload carried as JSON text) is walked as the object it is
  const content = { content: [{ type: 'text', text: JSON.stringify({ models: [{ slug: 'claude-opus-5.6' }] }) }] };
  assert.deepEqual(extractEntities(content), ['claude-opus-5.6']);
  // the cap: 40 tokens kept, the rest dropped, so a later argument naming the 41st cannot match
  const many = { models: Array.from({ length: 60 }, (_, i) => ({ slug: `model-${i}` })) };
  const got = extractEntities(many);
  assert.equal(got.length, MCP_ENTITY_CAP);
  assert.equal(got[0], 'model-0');
  assert.equal(got[39], 'model-39');
  assert.equal(got.includes('model-40'), false, 'the 41st slug is dropped by the cap');
  assert.equal(extractEntities(many, 5).length, 5, 'an explicit cap is honoured');
  assert.equal(extractEntities(many, 5)[4], 'model-4');
  // the two sides of one call
  const c = mcpCallEntities({ model: 'gemini-4-carbon', date: '2026-12-30', n: 3 }, { model: { slug: 'gemini-4-carbon', source: 'venice' } });
  assert.deepEqual(c.arg_entities, ['gemini-4-carbon']);
  assert.deepEqual(c.result_entities, ['gemini-4-carbon', 'venice']);
  assert.deepEqual(mcpCallEntities(null, null), { arg_entities: [], result_entities: [] });
  assert.deepEqual(parseEntityList('["a-model","A-Model","note",""]'), ['a-model']);
  assert.deepEqual(parseEntityList('not json'), []);
  assert.deepEqual(parseEntityList(null), []);
});

await test('v22 classifyMcpSessions: an argument entity from an earlier result in the same session is DEPENDENT; one that never appeared is INDEPENDENT', () => {
  const day = '2026-12-31';
  const rows = [
    // s1: a list, then a price for a slug the list returned — a conversation
    { id: 1, day, session_id: 's1', client: 'alpha', tool: 'cheapest_models', arg_entities: '[]', result_entities: JSON.stringify(['gemini-4-carbon', 'claude-opus-5.6']) },
    { id: 2, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: JSON.stringify(['gemini-4-carbon']), result_entities: JSON.stringify(['gemini-4-carbon', 'venice']) },
    // s2: one probe of a model it named itself — independent (its own result does not count)
    { id: 3, day, session_id: 's2', client: 'beta', tool: 'get_model_price', arg_entities: JSON.stringify(['z-ai-glm-5.3']), result_entities: JSON.stringify(['z-ai-glm-5.3', 'venice']) },
    // s3: a list, then a price for a model the list did NOT return — independent
    { id: 4, day, session_id: 's3', client: 'gamma', tool: 'cheapest_models', arg_entities: '[]', result_entities: JSON.stringify(['gemini-4-carbon']) },
    { id: 5, day, session_id: 's3', client: 'gamma', tool: 'get_model_price', arg_entities: JSON.stringify(['claude-opus-5.6']), result_entities: JSON.stringify(['claude-opus-5.6']) },
  ];
  const c = classifyMcpSessions(rows, [{ session_id: 's1', day, client: 'alpha' }, { session_id: 's2', day, client: 'beta' }, { session_id: 's3', day, client: 'gamma' }]);
  assert.deepEqual(Object.fromEntries(c.sessions.map((s) => [s.session_id, s.verdict])), { s1: 'dependent', s2: 'independent', s3: 'independent' });
  const s1 = c.sessions.find((s) => s.session_id === 's1');
  assert.equal(s1.calls, 2);
  assert.equal(s1.dependent_calls, 1, 'the list call itself was independent; the follow-up was the conversation');
  assert.deepEqual(c.calls, { dependent: 1, independent: 4, unattributed: 0, instrumented: 5 });
  assert.equal(c.instrumented_from, day);
});

await test('v22 classifyMcpSessions: order is the stored row id — a call whose argument appears only in a LATER result is independent', () => {
  const day = '2026-12-31';
  const listFirst = [
    { id: 1, day, session_id: 's1', client: 'alpha', tool: 'cheapest_models', arg_entities: '[]', result_entities: '["gemini-4-carbon"]' },
    { id: 2, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '["gemini-4-carbon"]', result_entities: '["gemini-4-carbon"]' },
  ];
  // given newest first: the classifier orders by id, so the stored order is the one used
  assert.equal(classifyMcpSessions([...listFirst].reverse(), []).sessions[0].verdict, 'dependent');
  // the same two calls stored the other way round: the price call came FIRST, so nothing was learned
  const priceFirst = [
    { id: 1, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '["gemini-4-carbon"]', result_entities: '["gemini-4-carbon"]' },
    { id: 2, day, session_id: 's1', client: 'alpha', tool: 'cheapest_models', arg_entities: '[]', result_entities: '["gemini-4-carbon"]' },
  ];
  assert.equal(classifyMcpSessions(priceFirst, []).sessions[0].verdict, 'independent');
});

await test('v22 classifyMcpSessions: an argument from ANOTHER session\'s result does not count', () => {
  const day = '2026-12-31';
  const rows = [
    { id: 1, day, session_id: 's1', client: 'alpha', tool: 'cheapest_models', arg_entities: '[]', result_entities: '["gemini-4-carbon"]' },
    { id: 2, day, session_id: 's2', client: 'beta', tool: 'get_model_price', arg_entities: '["gemini-4-carbon"]', result_entities: '["gemini-4-carbon"]' },
  ];
  const c = classifyMcpSessions(rows, []);
  assert.deepEqual(Object.fromEntries(c.sessions.map((s) => [s.session_id, s.verdict])), { s1: 'independent', s2: 'independent' });
  assert.equal(c.calls.dependent, 0);
});

await test('v22 classifyMcpSessions: a session with no mcp_calls rows (before v22) is UNKNOWN, never independent; unattributed calls are counted apart', () => {
  const day = '2026-12-31';
  const c = classifyMcpSessions(
    [{ id: 1, day, session_id: '', client: 'unattributed', tool: 'diem', arg_entities: '[]', result_entities: '["venice"]' }],
    [{ session_id: 'old-1', day, client: 'claude-code' }, { session_id: 'old-2', day: '2026-12-30', client: 'cursor' }],
  );
  assert.deepEqual(c.sessions.map((s) => [s.session_id, s.verdict, s.calls]), [['old-1', 'unknown', 0], ['old-2', 'unknown', 0]]);
  assert.deepEqual(c.calls, { dependent: 0, independent: 0, unattributed: 1, instrumented: 1 });
  assert.equal(c.instrumented_from, day);
  // an empty read is all zeros, no crash
  const e = classifyMcpSessions([], []);
  assert.deepEqual(e.sessions, []);
  assert.deepEqual(e.calls, { dependent: 0, independent: 0, unattributed: 0, instrumented: 0 });
  assert.equal(e.instrumented_from, null);
});

await test('v22 mcpSessionSummary: sessions/calls blocks, the plain line and the definitions; unknown calls = the tools/call total minus the classified ones', () => {
  const day = '2026-12-31';
  const callRows = [
    { id: 1, day, session_id: 's1', client: 'alpha', tool: 'cheapest_models', arg_entities: '[]', result_entities: '["gemini-4-carbon"]' },
    { id: 2, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '["gemini-4-carbon"]', result_entities: '["gemini-4-carbon","venice"]' },
    { id: 3, day, session_id: 's2', client: 'beta', tool: 'diem', arg_entities: '[]', result_entities: '["venice"]' },
    { id: 4, day, session_id: '', client: 'unattributed', tool: 'diem', arg_entities: '[]', result_entities: '["venice"]' },
  ];
  const sessionRows = [{ session_id: 's1', day, client: 'alpha' }, { session_id: 's2', day, client: 'beta' }, { session_id: 'old', day, client: 'claude-code' }];
  // request_log counted 7 tools/call in the window: 4 with entity rows, 3 without (pre-v22 / invalid name)
  const s = mcpSessionSummary({ callRows, sessionRows, totalCalls: 7 });
  assert.deepEqual(s.sessions, {
    total: 3, dependent: 1, independent: 1, unknown: 1, unknown_pre_v22: 1, unknown_no_data: 0,
    unattributed_calls: 1, instrumented: 2, instrumented_from: day,
    by_client: {
      alpha: { dependent: 1, independent: 0, unknown: 0 },
      beta: { dependent: 0, independent: 1, unknown: 0 },
      'claude-code': { dependent: 0, independent: 0, unknown: 1 },
    },
  });
  assert.deepEqual(s.calls, { total: 7, dependent: 1, independent: 2, unknown: 4, unattributed: 1, instrumented: 4 });
  assert.equal(s.sessions_line, '3 sessions: 1 dependent, 1 independent, 1 unknown (before v22 instrumentation); 1 call carried no session id the server knew');
  assert.equal(s.definitions.dependent, MCP_SESSION_DEFINITIONS.dependent);
  assert.ok(/earlier/i.test(s.definitions.dependent), 'the dependent definition says earlier result');
  assert.ok(/independent/i.test(s.definitions.independent), 'the independent definition is spelled out');
  assert.ok(/never/i.test(s.definitions.unknown), 'unknown is never counted as independent');
  // the unknown count is never negative, and dependent + independent + unknown always equals the
  // total: when the call rows outnumber a smaller request_log total, the rows win
  const s2 = mcpSessionSummary({ callRows, sessionRows, totalCalls: 1 });
  assert.equal(s2.calls.total, 4, '3 classified calls + 1 unattributed call were recorded');
  assert.equal(s2.calls.unknown, 1, 'the unattributed call is unknown, never independent');
  assert.equal(s2.calls.dependent + s2.calls.independent + s2.calls.unknown, s2.calls.total);
  // the line drops the parenthetical when nothing is unknown
  assert.equal(mcpSessionsLine({ total: 2, dependent: 1, independent: 1, unknown: 0 }, { unattributed: 0 }), '2 sessions: 1 dependent, 1 independent, 0 unknown');
  assert.equal(mcpSessionsLine({ total: 0 }, {}), 'no MCP session has called a tool in the last 14 days');
  // unavailable is an error, never zeros
  const u = mcpSessionUnavailable('mcp_calls could not be read');
  assert.equal(u.sessions.unavailable, true);
  assert.equal(u.sessions.total, null);
  assert.equal(u.calls.dependent, null);
  assert.match(u.sessions_line, /unavailable/);
});

await test('v22 summarizeUsage: mcp_tool_calls carries sessions, calls, sessions_line and definitions; an unreadable mcp_calls is unavailable, never 0', () => {
  const today = '2026-12-31';
  const days = usageDayWindow(today, 14);
  const callRows = [
    { id: 1, day: today, session_id: 's1', client: 'alpha', tool: 'cheapest_models', arg_entities: '[]', result_entities: '["gemini-4-carbon"]' },
    { id: 2, day: today, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '["gemini-4-carbon"]', result_entities: '["gemini-4-carbon"]' },
  ];
  const input = {
    dayRows: [{ day: today, path_group: 'mcp', hits: 3 }, { day: today, path_group: 'mcp_tool', hits: 3 }],
    toolRows: [{ tool: 'cheapest_models', hits: 1, last_day: today }, { tool: 'get_model_price', hits: 1, last_day: today }, { tool: 'diem', hits: 1, last_day: today }],
    callRows,
    sessionRows: [{ session_id: 's1', day: today, client: 'alpha' }],
  };
  const s = summarizeUsage(input, { today, days });
  const m = s.mcp_tool_calls;
  assert.equal(m.total, 3, 'the existing tool totals are unchanged');
  assert.deepEqual({ total: m.sessions.total, dependent: m.sessions.dependent, independent: m.sessions.independent, unknown: m.sessions.unknown, unattributed_calls: m.sessions.unattributed_calls }, { total: 1, dependent: 1, independent: 0, unknown: 0, unattributed_calls: 0 });
  assert.deepEqual({ total: m.calls.total, dependent: m.calls.dependent, independent: m.calls.independent, unknown: m.calls.unknown }, { total: 3, dependent: 1, independent: 1, unknown: 1 });
  assert.equal(m.sessions_line, '1 session: 1 dependent, 0 independent, 0 unknown');
  assert.equal(m.definitions.rule, MCP_SESSION_DEFINITIONS.rule);
  // the attribution rows still never count as requests
  assert.equal(s.today.total, 3);
  // the table could not be read: nulls and a reason, never zeros, and the rest of the payload intact
  const u = summarizeUsage({ ...input, callRows: null, sessionRows: null }, { today, days });
  assert.equal(u.mcp_tool_calls.sessions.unavailable, true);
  assert.equal(u.mcp_tool_calls.sessions.total, null);
  assert.equal(u.mcp_tool_calls.calls.unknown, null);
  assert.equal(u.mcp_tool_calls.total, 3, 'the tool totals are still reported');
  assert.equal(u.today.total, 3);
});

await test('v22 worker: a session that asks for a slug an earlier call returned is DEPENDENT; a one-shot probe is INDEPENDENT; a pre-v22 session is UNKNOWN', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const today = new Date().toISOString().slice(0, 10);
  // a session from before v22: mcp_sessions knows it, mcp_calls has no rows for it
  env.DB.sessions.set('sold0000000000000000000000000000', { day: today, client: 'claude-code' });
  const post = async (body, headers = {}) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* no body */ }
    await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
    return { res, json };
  };
  const toolCall = (id, sid, name, args) => post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, sid ? { 'mcp-session-id': sid } : {});
  // session A: initialize, list the cheapest models, then ask the price of the first slug it was given
  const a = (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Alpha', version: '1' } } })).res.headers.get('mcp-session-id');
  assert.ok(a, 'initialize issued a session id');
  const list = await toolCall(2, a, 'cheapest_models', { n: 5 });
  const listed = JSON.parse(list.json.result.content[0].text);
  assert.ok(listed.models.length >= 1, 'the list returned at least one priced model');
  const slug = listed.models[0].slug;
  await toolCall(3, a, 'get_model_price', { model: slug });
  // session B: one probe of a model it named itself — no earlier result to have learned it from
  const b = (await post({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Beta', version: '1' } } })).res.headers.get('mcp-session-id');
  await toolCall(5, b, 'get_model_price', { model: 'some-other-model' });
  // a call with no session header at all: unattributed, never classified
  await toolCall(6, null, 'diem', {});
  // session C: ONE POST carrying a batch of two tools/call messages — both rows are stored, in order
  const c = (await post({ jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Gamma', version: '1' } } })).res.headers.get('mcp-session-id');
  const batch = await post([
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 3 } } },
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: slug } } },
  ], { 'mcp-session-id': c });
  assert.equal(batch.json.length, 2, 'the batch answered both calls');
  // the rows: one per tools/call that reached a runner, in call order, with the entity tokens
  assert.equal(env.DB.mcpCalls.length, 6);
  assert.deepEqual(env.DB.mcpCalls.map((r) => [r.tool, r.session_id, JSON.parse(r.arg_entities)]), [
    ['cheapest_models', a, []],
    ['get_model_price', a, [slug]],
    ['get_model_price', b, ['some-other-model']],
    ['diem', '', []],
    ['cheapest_models', c, []],
    ['get_model_price', c, [slug]],
  ]);
  assert.ok(JSON.parse(env.DB.mcpCalls[0].result_entities).includes(slug), 'the list row stored the slugs it returned');
  assert.equal(env.DB.mcpCalls[3].client, 'unattributed', 'a session-less call is stored unattributed');
  assert.equal(env.DB.mcpCalls[4].result_ok, 1);
  const u = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u.res.status, 200);
  const m = u.body.mcp_tool_calls;
  assert.deepEqual({ total: m.sessions.total, dependent: m.sessions.dependent, independent: m.sessions.independent, unknown: m.sessions.unknown, unattributed_calls: m.sessions.unattributed_calls }, { total: 4, dependent: 2, independent: 1, unknown: 1, unattributed_calls: 1 });
  assert.deepEqual(m.sessions.by_client, {
    alpha: { dependent: 1, independent: 0, unknown: 0 },
    beta: { dependent: 0, independent: 1, unknown: 0 },
    gamma: { dependent: 1, independent: 0, unknown: 0 },
    'claude-code': { dependent: 0, independent: 0, unknown: 1 },
  });
  assert.deepEqual({ total: m.calls.total, dependent: m.calls.dependent, independent: m.calls.independent, unknown: m.calls.unknown, unattributed: m.calls.unattributed }, { total: 6, dependent: 2, independent: 3, unknown: 1, unattributed: 1 });
  assert.equal(m.sessions_line, '4 sessions: 2 dependent, 1 independent, 1 unknown (before v22 instrumentation); 1 call carried no session id the server knew');
  assert.equal(m.definitions.dependent, MCP_SESSION_DEFINITIONS.dependent);
  // the v19 per-client counts are unchanged by the split
  assert.deepEqual(m.by_client, { alpha: { cheapest_models: 1, get_model_price: 1 }, beta: { get_model_price: 1 }, gamma: { cheapest_models: 1, get_model_price: 1 }, unattributed: { diem: 1 } });
  assert.equal(u.body.today.mcp_calls, 8, 'the mcp_calls rows are not extra requests (3 initialize + 5 tools/call POSTs)');
});

await test('v22 worker: a failed mcp_calls write leaves the response untouched, a transient create failure is retried, and an unreadable table is unavailable, never 0', async () => {
  stubFetch();
  const post = (worker, env, body, headers = {}) => {
    const waits = [];
    return Promise.resolve(worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } })).then(async (res) => {
      const json = await res.json();
      await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
      return { res, json };
    });
  };
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } };
  // the table cannot be created: the tools/call answer is a normal 200 result, nothing is stored
  const w1 = await freshWorker();
  const env1 = { DB: fakeD1({ mcpCallsFails: true }) };
  const r1 = await post(w1, env1, body);
  assert.equal(r1.res.status, 200);
  assert.ok(r1.json.result && Array.isArray(r1.json.result.content), 'the tools/call result is intact when the mcp_calls write fails');
  assert.equal(env1.DB.mcpCalls.length, 0);
  const u1 = await call(w1, env1, '/api/usage?fresh=1');
  assert.equal(u1.res.status, 200, 'the rest of /api/usage still answers');
  assert.equal(u1.body.mcp_tool_calls.sessions.unavailable, true, 'an unreadable mcp_calls table is unavailable, never a zero');
  assert.equal(u1.body.mcp_tool_calls.sessions.total, null);
  assert.equal(u1.body.mcp_tool_calls.calls.dependent, null);
  assert.match(u1.body.mcp_tool_calls.sessions_line, /unavailable/);
  assert.equal(u1.body.mcp_tool_calls.total, 1, 'the tool total from request_log is still reported');
  // the create fails once (transient): the first call stores nothing, the next one retries the
  // create and stores its row — the isolate is not written off
  const w2 = await freshWorker();
  const env2 = { DB: fakeD1({ mcpCallsDdlFails: 1 }) };
  await post(w2, env2, body);
  assert.equal(env2.DB.mcpCalls.length, 0, 'the first write failed with the create');
  await post(w2, env2, body);
  assert.equal(env2.DB.mcpCalls.length, 1, 'the next call retried the create and stored its row');
  // the table exists but cannot be read: unavailable again, never zeros
  const w3 = await freshWorker();
  const env3 = { DB: fakeD1({ mcpCallsReadFails: true }) };
  await post(w3, env3, body);
  const u3 = await call(w3, env3, '/api/usage?fresh=1');
  assert.equal(u3.res.status, 200);
  assert.equal(u3.body.mcp_tool_calls.sessions.unavailable, true);
  assert.equal(u3.body.mcp_tool_calls.calls.unknown, null);
});

await test('v22 fix: a session id the server never issued is unattributed (never a session), and a stored call with no entity token is UNKNOWN, never independent', () => {
  const day = '2026-12-31';
  const rows = [
    // an id no initialize here issued: the client label is 'unattributed' — never a real session
    { id: 1, day, session_id: 'sffffffffffffffffffffffffffffffff', client: 'unattributed', tool: 'cheapest_models', arg_entities: '[]', result_entities: '["gemini-4-carbon"]' },
    { id: 2, day, session_id: 'sffffffffffffffffffffffffffffffff', client: 'unattributed', tool: 'get_model_price', arg_entities: '["gemini-4-carbon"]', result_entities: '["gemini-4-carbon"]' },
    // a real session: one stored call that carried no entity token on either side, then a real probe
    { id: 3, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '[]', result_entities: '[]' },
    { id: 4, day, session_id: 's1', client: 'alpha', tool: 'diem', arg_entities: '[]', result_entities: '["venice"]' },
  ];
  const sessionRows = [{ session_id: 's1', day, client: 'alpha' }];
  const c = classifyMcpSessions(rows, sessionRows);
  assert.deepEqual(c.sessions.map((s) => [s.session_id, s.verdict, s.calls, s.unknown_reason]), [['s1', 'independent', 2, null]],
    'no session is invented for the bogus id, and the no-data call does not make its session unknown');
  assert.equal(c.calls.unattributed, 2, 'the calls on the bogus id are unattributed');
  assert.equal(c.calls.dependent, 0, 'and never classified, even though the second named a slug the first returned');
  assert.equal(c.calls.independent, 1, 'only the call that carried an entity token is classified');
  assert.equal(c.calls.instrumented, 3, 'the three rows that carried an entity token');
  assert.equal(c.nodata, 1);
  const s = mcpSessionSummary({ callRows: rows, sessionRows, totalCalls: 0 });
  assert.deepEqual({ total: s.sessions.total, dependent: s.sessions.dependent, independent: s.sessions.independent, unknown: s.sessions.unknown, unattributed_calls: s.sessions.unattributed_calls }, { total: 1, dependent: 0, independent: 1, unknown: 0, unattributed_calls: 2 });
  // with no request_log total the stored rows are the baseline: total = dependent + independent + unknown
  assert.deepEqual(s.calls, { total: 4, dependent: 0, independent: 1, unknown: 3, unattributed: 2, instrumented: 3 });
  assert.equal(s.calls.dependent + s.calls.independent + s.calls.unknown, s.calls.total);
  assert.equal(s.sessions_line, '1 session: 0 dependent, 1 independent, 0 unknown; 2 calls carried no session id the server knew');
});

await test('v22 fix: a session whose calls carried no entity token is UNKNOWN (no entity data), never independent; the line names the reason', () => {
  const day = '2026-12-31';
  const callRows = [
    { id: 1, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '[]', result_entities: '[]' },
    { id: 2, day, session_id: 's1', client: 'alpha', tool: 'get_model_price', arg_entities: '[]', result_entities: '[]' },
  ];
  const sessionRows = [{ session_id: 's1', day, client: 'alpha' }, { session_id: 'old', day, client: 'claude-code' }];
  const s = mcpSessionSummary({ callRows, sessionRows, totalCalls: 2 });
  assert.deepEqual({
    total: s.sessions.total, dependent: s.sessions.dependent, independent: s.sessions.independent, unknown: s.sessions.unknown,
    pre: s.sessions.unknown_pre_v22, nodata: s.sessions.unknown_no_data,
  }, { total: 2, dependent: 0, independent: 0, unknown: 2, pre: 1, nodata: 1 });
  assert.deepEqual(s.calls, { total: 2, dependent: 0, independent: 0, unknown: 2, unattributed: 0, instrumented: 0 });
  assert.equal(s.sessions_line, '2 sessions: 0 dependent, 0 independent, 2 unknown (before v22 instrumentation or no entity data)');
  // only no-data unknown sessions: the line names that reason alone
  const only = mcpSessionSummary({ callRows, sessionRows: [{ session_id: 's1', day, client: 'alpha' }], totalCalls: 2 });
  assert.deepEqual({ pre: only.sessions.unknown_pre_v22, nodata: only.sessions.unknown_no_data }, { pre: 0, nodata: 1 });
  assert.equal(only.sessions_line, '1 session: 0 dependent, 0 independent, 1 unknown (no entity data stored)');
  // only unattributed calls: no session at all, and the line says so instead of "no session has called a tool"
  const un = mcpSessionSummary({ callRows: [{ id: 1, day, session_id: '', client: 'unattributed', tool: 'diem', arg_entities: '[]', result_entities: '["venice"]' }], sessionRows: [], totalCalls: 1 });
  assert.equal(un.sessions.total, 0);
  assert.equal(un.sessions.unattributed_calls, 1);
  assert.deepEqual(un.calls, { total: 1, dependent: 0, independent: 0, unknown: 1, unattributed: 1, instrumented: 1 });
  assert.equal(un.sessions_line, 'no identified MCP session in the last 14 days; 1 call carried no session id the server knew');
  // unavailable carries the new keys as nulls too (never 0)
  const u = mcpSessionUnavailable('mcp_calls could not be read');
  assert.equal(u.sessions.unknown_pre_v22, null);
  assert.equal(u.sessions.unknown_no_data, null);
});

await test('v22 worker: a session id the server never issued is stored sessionless and counted unattributed, never a session; the v19 unattributed count agrees', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const post = async (body, headers = {}) => {
    const waits = [];
    const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => { waits.push(p); } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* no body */ }
    await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
    return { res, json };
  };
  const bogus = { 'mcp-session-id': 'sffffffffffffffffffffffffffffffff' };
  // two calls on an id no initialize ever issued: the second names a slug the first returned
  const first = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 5 } } }, bogus);
  const slug = JSON.parse(first.json.result.content[0].text).models[0].slug;
  await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: slug } } }, bogus);
  assert.equal(env.DB.mcpCalls.length, 2);
  assert.deepEqual(env.DB.mcpCalls.map((r) => [r.session_id, r.client]), [['', 'unattributed'], ['', 'unattributed']], 'a bogus id is not a session: stored sessionless');
  assert.ok(JSON.parse(env.DB.mcpCalls[0].result_entities).includes(slug), 'the row still carries its entity tokens');
  const u = await call(worker, env, '/api/usage?fresh=1');
  const m = u.body.mcp_tool_calls;
  assert.equal(m.unattributed, 2, 'the v19 count says unattributed');
  assert.equal(m.sessions.total, 0, 'no session was invented for the bogus id');
  assert.equal(m.sessions.unattributed_calls, 2);
  assert.deepEqual(m.sessions.by_client, {}, 'and no client bucket was invented either');
  assert.deepEqual({ total: m.calls.total, dependent: m.calls.dependent, independent: m.calls.independent, unknown: m.calls.unknown, unattributed: m.calls.unattributed }, { total: 2, dependent: 0, independent: 0, unknown: 2, unattributed: 2 });
  assert.equal(m.calls.dependent + m.calls.independent + m.calls.unknown, m.calls.total);
  assert.equal(m.sessions_line, 'no identified MCP session in the last 14 days; 2 calls carried no session id the server knew');
  // a real session right after is still attributed and classified
  const init = await post({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Delta', version: '1' } } });
  const sid = init.res.headers.get('mcp-session-id');
  assert.ok(sid, 'initialize issued a session id');
  await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 5 } } }, { 'mcp-session-id': sid });
  await post({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: slug } } }, { 'mcp-session-id': sid });
  const u2 = await call(worker, env, '/api/usage?fresh=1');
  const m2 = u2.body.mcp_tool_calls;
  assert.deepEqual({ total: m2.sessions.total, dependent: m2.sessions.dependent, independent: m2.sessions.independent, unknown: m2.sessions.unknown, unattributed_calls: m2.sessions.unattributed_calls }, { total: 1, dependent: 1, independent: 0, unknown: 0, unattributed_calls: 2 });
  assert.deepEqual({ total: m2.calls.total, dependent: m2.calls.dependent, independent: m2.calls.independent, unknown: m2.calls.unknown, unattributed: m2.calls.unattributed }, { total: 4, dependent: 1, independent: 1, unknown: 2, unattributed: 2 });
  assert.equal(m2.sessions_line, '1 session: 1 dependent, 0 independent, 0 unknown; 2 calls carried no session id the server knew');
});

await test('v22 worker: a transient mcp_calls create failure is not cached — the next /api/usage retries it and reports a measured read, not unavailable', async () => {
  stubFetch();
  const worker = await freshWorker();
  const env = { DB: fakeD1({ mcpCallsDdlFails: 1 }) };
  const u1 = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u1.res.status, 200, 'the read still answers 200 while mcp_calls is unreadable');
  assert.equal(u1.body.mcp_tool_calls.sessions.unavailable, true, 'the first read could not create the table: unavailable, never 0');
  assert.equal(u1.body.mcp_tool_calls.sessions.total, null);
  const u2 = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u2.res.status, 200);
  assert.equal(u2.body.mcp_tool_calls.sessions.unavailable, undefined, 'the create was retried, not cached as failed');
  assert.equal(u2.body.mcp_tool_calls.sessions.total, 0, 'an empty table is a measured zero-session read');
  assert.equal(u2.body.mcp_tool_calls.calls.total, 0);
  assert.equal(u2.body.mcp_tool_calls.sessions_line, 'no MCP session has called a tool in the last 14 days');
  // and a tools/call on the same isolate now stores its row on the first try
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'diem', arguments: {} } }),
  }), env, { waitUntil: (p) => { waits.push(p); } });
  assert.equal(res.status, 200);
  await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
  assert.equal(env.DB.mcpCalls.length, 1, 'the table exists now: the row was stored');
  assert.equal(env.DB.mcpCalls[0].session_id, '', 'a sessionless call is stored sessionless');
  const u3 = await call(worker, env, '/api/usage?fresh=1');
  assert.equal(u3.body.mcp_tool_calls.sessions.unattributed_calls, 1);
  assert.equal(u3.body.mcp_tool_calls.calls.unknown, 1);
  assert.equal(u3.body.mcp_tool_calls.calls.dependent, 0);
});

console.log(`\n${passed} usage tests passed${process.exitCode ? ' (with failures)' : ''}`);
