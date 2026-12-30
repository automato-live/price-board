// worker/usage.js — v12: the price board's own traffic measurement (GET /api/usage).
//
// Every request the worker answers is recorded into D1 table `request_log` as one aggregate
// row per (day, path_group, path, referer_host, ua_class), counted with an upsert so a day of
// traffic stays a handful of rows instead of one row per hit. The write runs in ctx.waitUntil
// (never on the response path) and a failed write is silent: it never changes a response or a
// status code.
//
// This module holds the pure parts (no D1, no DOM): how a path is grouped, how a referer is
// reduced to a host, how a user agent is classified, the 14-day window and the summary that
// turns the grouped rows into the /api/usage payload. test/usage.test.mjs calls them directly.
//
// /card/* and /badge/* are counted apart (card_hits, badge_hits, and embed_hits = both) because
// those are embed and picture hits, not page visits. MCP tools/call are recorded as rows with
// path_group 'mcp_tool' and path = the tool name, so the payload can say which tools agents call.

export const USAGE_WINDOW_DAYS = 14;
export const USAGE_CACHE_SECONDS = 600; // 10 minutes, the same as the board cache
export const USAGE_NOTE = 'A day with recorded:false has no rows in request_log (the log started 2026-12-29, or no request arrived): that is not a measured zero. OPTIONS preflight is not counted.';

// v19: the client label on a tools/call row whose Mcp-Session-Id matched no initialize
export const UNATTRIBUTED = 'unattributed';

// The request path groups and the payload field each one lands in. `mcp_tool` rows are counted
// separately in mcp_tool_calls (they are tool calls inside a POST /mcp, not extra requests).
export const GROUP_FIELDS = {
  page: 'page_views',
  api: 'api_calls',
  mcp: 'mcp_calls',
  card: 'card_hits',
  badge: 'badge_hits',
  feed: 'feed_hits',
  llms: 'llms_hits',
  sitemap: 'sitemap_hits',
  tool: 'tool_calls',
  other: 'other',
};

export const COUNT_FIELDS = ['total', 'page_views', 'api_calls', 'mcp_calls', 'card_hits', 'badge_hits', 'embed_hits', 'feed_hits', 'llms_hits', 'sitemap_hits', 'tool_calls', 'other'];

// The API endpoint names that keep their own path in the log; any other /api/... collapses to
// /api/* so a scanner spraying random paths cannot create a row per guess.
const KNOWN_API = new Set(['prices', 'prices.csv', 'model', 'changes', 'alerts', 'movers', 'cheapest', 'history', 'watchlist', 'diem', 'antseed', 'surplus', 'stats', 'health', 'board', 'usage', 'gaps', 'sellers']);

const SAFE_SEG = /^[a-z0-9][a-z0-9._-]{0,59}$/i;

/** The UTC days of the window, oldest first, ending on `today` (inclusive). */
export function usageDayWindow(today, n = USAGE_WINDOW_DAYS) {
  const count = Number.isInteger(n) && n > 0 ? n : USAGE_WINDOW_DAYS;
  const t = Date.parse(`${String(today)}T00:00:00.000Z`);
  if (!Number.isFinite(t)) return [];
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push(new Date(t - i * 86400000).toISOString().slice(0, 10));
  return out;
}

/** Reduce a request pathname (query string already gone) to { path, path_group }.
 *  The path is bounded: known routes keep their own name (so "top paths" is readable), anything
 *  unknown or unsafe collapses to a wildcard, so the log cannot grow a row per guessed URL. */
export function normalizePath(pathname) {
  const raw = String(pathname ?? '/');
  const p = raw.replace(/\/+$/, '') || '/';
  if (p === '/' || p === '/index.html') return { path: '/', path_group: 'page' };
  if (p === '/stats' || p === '/changes' || p === '/calculator' || p === '/cards') return { path: p, path_group: 'page' };
  if (p === '/card') return { path: '/cards', path_group: 'page' };
  // v17: the multi-page research site — each page keeps its own name in top_paths, as a page view
  if (p === '/prices' || p === '/venues' || p === '/diem' || p === '/charts' || p === '/api-docs' || p === '/about') return { path: p, path_group: 'page' };
  const m = /^\/(?:m|model)\/([^/]+)$/.exec(p);
  if (m) {
    let slug = m[1];
    try { slug = decodeURIComponent(slug); } catch { /* keep raw */ }
    return { path: SAFE_SEG.test(slug) ? `/m/${slug.toLowerCase()}` : '/m/*', path_group: 'page' };
  }
  if (p === '/mcp') return { path: '/mcp', path_group: 'mcp' };
  // v14: the MCP server card keeps its own path (counted in `other`, like the chart embeds)
  if (p === '/.well-known/mcp.json' || p === '/.well-known/mcp/server-card.json') return { path: p, path_group: 'other' };
  // v13: the embeddable charts keep their own path name so top_paths shows them, counted in `other`
  // (the /api/usage payload fields are unchanged)
  // (the extension is optional on the route, so /chart/gap counts as /chart/gap.svg too)
  const chart = /^\/chart\/(gap|changes)(?:\.svg)?$/.exec(p);
  if (chart) return { path: `/chart/${chart[1]}.svg`, path_group: 'other' };
  if (p === '/feed.xml') return { path: '/feed.xml', path_group: 'feed' };
  if (p === '/llms.txt') return { path: '/llms.txt', path_group: 'llms' };
  if (p === '/sitemap.xml') return { path: '/sitemap.xml', path_group: 'sitemap' };
  if (p === '/robots.txt' || p === '/favicon.ico') return { path: p, path_group: 'other' };
  if (p === '/tool') return { path: '/tool', path_group: 'tool' };
  const card = /^\/card\/([^/]+)$/.exec(p);
  if (card) {
    const f = card[1];
    return { path: SAFE_SEG.test(f) ? `/card/${f.toLowerCase()}` : '/card/*', path_group: 'card' };
  }
  const badge = /^\/badge\/([^/]+)$/.exec(p);
  if (badge) {
    const f = badge[1];
    return { path: SAFE_SEG.test(f) ? `/badge/${f.toLowerCase()}` : '/badge/*', path_group: 'badge' };
  }
  if (p.startsWith('/api/')) {
    const name = p.slice(5).toLowerCase();
    return { path: KNOWN_API.has(name) ? `/api/${name}` : '/api/*', path_group: 'api' };
  }
  return { path: 'other', path_group: 'other' };
}

/** The referer's host, lowercased, without port or path — '' when absent or unreadable.
 *  So an embed shows up as the host that linked the badge or card, and a social post as t.co /
 *  x.com / farcaster.xyz, with nothing per-visitor stored. */
export function refererHost(referer) {
  const s = String(referer ?? '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const h = String(u.hostname ?? '').toLowerCase();
    if (!h || h.length > 80) return '';
    return /^[a-z0-9.-]+$/.test(h) ? h : '';
  } catch {
    return '';
  }
}

// Order matters: link-preview fetchers first (they carry "Mozilla" too), then crawlers/bots,
// then scripted clients (agents), then browsers.
const UA_RULES = [
  ['preview', /farcaster|warpcast|twitterbot|facebookexternalhit|telegrambot|discordbot|slackbot|whatsapp|embedly|iframely|cardyb|mastodon|bluesky|linkedinbot|pinterest|skypeuripreview|redditbot/i],
  ['bot', /bot\b|crawler|spider|slurp|gptbot|claudebot|ccbot|perplexity|amazonbot|applebot|yandex|baidu|duckduckbot|semrush|ahrefs|mj12|petalbot|headless/i],
  ['agent', /curl\/|wget\/|python-requests|python-httpx|httpx\/|aiohttp|python-urllib|node-fetch|undici|^node\b|axios|got \(|okhttp|go-http-client|java\/|libwww|postmanruntime|insomnia|^mcp|mcp-|claude|anthropic|openai|langchain|llamaindex|bun\/|deno\/|python\/|ruby|php\//i],
  ['browser', /mozilla\/|applewebkit|gecko\/|chrome\/|safari|firefox\/|edg\//i],
];

/** Coarse client class of a user agent: 'preview' | 'bot' | 'agent' | 'browser' | 'none' | 'other'. */
export function uaClass(ua) {
  const s = String(ua ?? '').trim();
  if (!s) return 'none';
  for (const [name, re] of UA_RULES) if (re.test(s)) return name;
  return 'other';
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function emptyDayCounts() {
  const o = {};
  for (const f of COUNT_FIELDS) o[f] = 0;
  return o;
}

/** Turn the grouped request_log rows into the /api/usage payload.
 *  input: { dayRows: [{day, path_group, hits}], pathRows: [{path_group, path, hits}] (today),
 *           refererTodayRows: [{referer_host, hits}], refererRangeRows: [{referer_host, hits}],
 *           toolRows: [{tool, hits, last_day}] }
 *  Every day of the window is present (oldest first) with its counts and recorded:true/false. */
export function summarizeUsage(input, { today, days } = {}) {
  const dayList = Array.isArray(days) && days.length ? days : usageDayWindow(today, USAGE_WINDOW_DAYS);
  const map = new Map(dayList.map((d) => [d, { day: d, ...emptyDayCounts(), recorded: false, mcp_tool_calls: 0 }]));
  for (const r of Array.isArray(input?.dayRows) ? input.dayRows : []) {
    const day = String(r?.day ?? '');
    if (!map.has(day)) continue;
    const hits = num(r.hits);
    const grp = String(r?.path_group ?? '');
    const rec = map.get(day);
    // v14: MCP attribution rows (which tool, which JSON-RPC method, which client) are inside a
    // POST /mcp, not extra requests: they never enter the request total
    if (grp === 'mcp_tool') {
      rec.mcp_tool_calls += hits;
      if (hits > 0) rec.recorded = true;
      continue;
    }
    if (grp === 'mcp_method' || grp === 'mcp_client') {
      if (hits > 0) rec.recorded = true;
      continue;
    }
    const field = GROUP_FIELDS[grp] ?? 'other';
    rec[field] += hits;
    rec.total += hits;
    if (grp === 'card' || grp === 'badge') rec.embed_hits += hits;
    if (hits > 0) rec.recorded = true;
  }
  const dayArr = dayList.map((d) => map.get(d));
  const totals_14d = emptyDayCounts();
  for (const d of dayArr) for (const f of COUNT_FIELDS) totals_14d[f] += d[f];
  const todayRec = map.get(today) ?? { day: today, ...emptyDayCounts(), recorded: false, mcp_tool_calls: 0 };
  const topPaths = (Array.isArray(input?.pathRows) ? input.pathRows : [])
    .map((r) => ({ path: String(r?.path ?? ''), path_group: String(r?.path_group ?? ''), hits: num(r?.hits) }))
    .filter((r) => r.path && r.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path))
    .slice(0, 20);
  const refs = (rows) => (Array.isArray(rows) ? rows : [])
    .map((r) => ({ host: String(r?.referer_host ?? ''), hits: num(r?.hits) }))
    .filter((r) => r.host && r.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.host.localeCompare(b.host))
    .slice(0, 20);
  const tools = (Array.isArray(input?.toolRows) ? input.toolRows : [])
    .map((r) => ({ tool: String(r?.tool ?? r?.path ?? ''), calls: num(r?.hits), last_day: r?.last_day ?? null }))
    .filter((t) => t.tool && t.calls > 0)
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  // v14: which JSON-RPC methods and which clients (initialize params.clientInfo.name) reached /mcp
  const methods = (Array.isArray(input?.methodRows) ? input.methodRows : [])
    .map((r) => ({ method: String(r?.method ?? r?.path ?? ''), calls: num(r?.hits), last_day: r?.last_day ?? null }))
    .filter((m) => m.method && m.calls > 0)
    .sort((a, b) => b.calls - a.calls || a.method.localeCompare(b.method));
  const clients = (Array.isArray(input?.clientRows) ? input.clientRows : [])
    .map((r) => ({ client: String(r?.client ?? r?.path ?? ''), calls: num(r?.hits), last_day: r?.last_day ?? null }))
    .filter((c) => c.client && c.calls > 0)
    .sort((a, b) => b.calls - a.calls || a.client.localeCompare(b.client));
  // v19: per-client attribution — which client called which tool. A tools/call whose session was
  // unknown is recorded under 'unattributed', never guessed, so by_client always sums to the total.
  const byClient = {};
  for (const r of Array.isArray(input?.byClientRows) ? input.byClientRows : []) {
    const client = String(r?.client ?? r?.ua_class ?? '').trim() || UNATTRIBUTED;
    const tool = String(r?.tool ?? r?.path ?? '').trim();
    const calls = num(r?.hits);
    if (!tool || calls <= 0) continue;
    if (!byClient[client]) byClient[client] = {};
    byClient[client][tool] = (byClient[client][tool] ?? 0) + calls;
  }
  const byClientSorted = {};
  for (const client of Object.keys(byClient).sort((a, b) => {
    const ta = Object.values(byClient[a]).reduce((s, n) => s + n, 0);
    const tb = Object.values(byClient[b]).reduce((s, n) => s + n, 0);
    return tb - ta || a.localeCompare(b);
  })) {
    byClientSorted[client] = {};
    for (const tool of Object.keys(byClient[client]).sort((a, b) => byClient[client][b] - byClient[client][a] || a.localeCompare(b))) {
      byClientSorted[client][tool] = byClient[client][tool];
    }
  }
  const unattributed = Object.values(byClientSorted[UNATTRIBUTED] ?? {}).reduce((s, n) => s + n, 0);
  return {
    day: today,
    window_days: dayList.length,
    days: dayArr,
    days_recorded: dayArr.filter((d) => d.recorded).length,
    totals_14d,
    today: {
      day: today,
      recorded: todayRec.recorded,
      total: todayRec.total,
      page_views: todayRec.page_views,
      api_calls: todayRec.api_calls,
      mcp_calls: todayRec.mcp_calls,
      card_hits: todayRec.card_hits,
      badge_hits: todayRec.badge_hits,
      embed_hits: todayRec.embed_hits,
      feed_hits: todayRec.feed_hits,
      llms_hits: todayRec.llms_hits,
      sitemap_hits: todayRec.sitemap_hits,
      tool_calls: todayRec.tool_calls,
      other: todayRec.other,
      top_paths: topPaths,
      top_referers: refs(input?.refererTodayRows),
    },
    top_referers_14d: refs(input?.refererRangeRows),
    mcp_tool_calls: {
      total: tools.reduce((s, t) => s + t.calls, 0),
      tools,
      // v19: client -> { tool -> calls }, from the Mcp-Session-Id the tools/call carried. A call
      // with no known session is 'unattributed' (never guessed); unattributed is its call count.
      by_client: byClientSorted,
      unattributed,
    },
    mcp_methods: { total: methods.reduce((s, m) => s + m.calls, 0), methods },
    mcp_clients: { total: clients.reduce((s, c) => s + c.calls, 0), clients },
    note: USAGE_NOTE,
  };
}
