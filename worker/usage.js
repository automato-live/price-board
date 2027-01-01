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
export const USAGE_NOTE = 'A day with recorded:false has no rows in request_log (the log started 2026-12-29, or no request arrived): that is not a measured zero. OPTIONS preflight is not counted. Scope of the MCP tool call counts (v47): days[].mcp_tool_calls (and today.mcp_tool_calls, and mcp_tool_calls.today.total) are ONE UTC DAY, the row of that day; mcp_tool_calls.total and mcp_tool_calls.tools are the whole 14-day window (mcp_tool_calls.scope "window", window_from..window_to), never one day. The two agree by construction: sum(days[].mcp_tool_calls) = mcp_tool_calls.total, and mcp_tool_calls.today.total = the today row\'s mcp_tool_calls.';

// v47: what mcp_tool_calls.total and mcp_tool_calls.tools cover — the whole window, not the day
export const MCP_TOOL_CALLS_SCOPE = 'window';
export const MCP_TOOL_CALLS_NOTE = 'total, tools and tools_total are summed over the whole 14-day window (window_from..window_to); today (today.total, today.by_tool) is one UTC day and always equals the today row\'s mcp_tool_calls (days[].mcp_tool_calls for that day) and today.mcp_tool_calls. For one day use mcp_tool_calls.today or the day row; tools_total is the calls covered by the listed tool names (top 20), total counts every mcp_tool row of the window. today.by_tool is null when the read did not carry per-day tool rows, never a made-up empty list. A day with no tools/call row has 0 and does not mean no traffic.';

// v19: the client label on a tools/call row whose Mcp-Session-Id matched no initialize
export const UNATTRIBUTED = 'unattributed';

// ── v22: conversation vs list — did a client ever use what a tools/call returned? ──
// A session is DEPENDENT (a conversation) when one of its tools/call messages passed an argument
// entity (a model slug, source name, venue or model id) that had appeared in the result payload of
// an EARLIER tools/call in the same session; otherwise INDEPENDENT (a list or a probe). A session
// with no post-v22 entity data is UNKNOWN — never counted as independent.
//
// Per call, D1 table mcp_calls stores arg_entities and result_entities: JSON arrays of lowercase
// tokens, at most MCP_ENTITY_CAP each. Only slug-shaped tokens are kept (a token with a space, a
// URL, a date, a wallet address or a field name is dropped), so free text an argument may carry is
// never stored — a model slug or a venue name is all this records.
export const MCP_ENTITY_CAP = 40;
const ENTITY_TOKEN = /^[a-z0-9][a-z0-9._:\/-]{1,58}[a-z0-9]$/;
// words that are field names or plain English, never an entity on their own (venues and sources —
// venice, openrouter, antseed, surplus — are NOT here: they are entities)
const ENTITY_STOP = new Set([
  'true', 'false', 'null', 'none', 'yes', 'ok', 'error', 'note', 'notes', 'source', 'sources', 'model', 'models',
  'slug', 'name', 'venue', 'venues', 'price', 'prices', 'input', 'output', 'blended', 'day', 'days', 'date',
  'list', 'text', 'json', 'tool', 'tools', 'result', 'content', 'type', 'value', 'count', 'total', 'usd',
  'spot', 'free', 'paid', 'rose', 'cut', 'new', 'old', 'from', 'key', 'rank', 'url', 'http', 'https', 'error',
  'answer', 'title', 'status', 'items', 'data', 'rows', 'page', 'next', 'prev', 'more', 'info', 'meta',
]);
// keys whose values are the entities first (a slug before a URL, a source before a note)
const ENTITY_PREFERRED_KEYS = ['slug', 'model', 'model_id', 'modelId', 'source', 'venue', 'provider', 'providerModelId', 'provider_model_id', 'seller', 'tool', 'name', 'key', 'id'];

/** One entity token from a string: lowercase, 3..60 chars, slug-shaped, contains a letter, and not
 *  a date, a wallet address, a URL, a field name or a plain English word. '' when it is none. */
export function entityToken(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
  if (s.length < 3 || s.length > 60) return '';
  if (s.includes('://') || /\s/.test(s)) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return ''; // a date or a timestamp (2026-12-31T00:00:00.000Z)
  if (/^0x[0-9a-f]{8,}$/.test(s)) return ''; // a hex address
  if (!ENTITY_TOKEN.test(s)) return '';
  if (!/[a-z]/.test(s)) return ''; // digits and punctuation only
  if (ENTITY_STOP.has(s)) return '';
  return s;
}

/** Every entity token in a JSON value (an argument object or a tool's result payload), lowercase,
 *  de-duplicated, preferred keys first, capped at `cap` (default MCP_ENTITY_CAP = 40). A string
 *  holding a JSON payload (an MCP content block) is walked as the object it is. Never throws. */
export function extractEntities(value, cap = MCP_ENTITY_CAP) {
  const limit = Number.isInteger(cap) && cap > 0 ? cap : MCP_ENTITY_CAP;
  const out = [];
  const seen = new Set();
  const push = (v) => {
    if (out.length >= limit) return;
    const t = entityToken(v);
    if (!t || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  const walk = (v, depth) => {
    if (out.length >= limit || v === null || v === undefined || depth > 8) return;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s.length > 1 && s.length <= 200000 && (s[0] === '{' || s[0] === '[')) {
        try { walk(JSON.parse(s), depth + 1); return; } catch { /* not JSON: treat it as a plain string */ }
      }
      push(v);
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (typeof v === 'object') {
      for (const k of ENTITY_PREFERRED_KEYS) if (Object.prototype.hasOwnProperty.call(v, k)) walk(v[k], depth + 1);
      for (const k of Object.keys(v)) if (!ENTITY_PREFERRED_KEYS.includes(k)) walk(v[k], depth + 1);
    }
  };
  try { walk(value, 0); } catch { /* a value that cannot be walked yields the tokens read so far */ }
  return out;
}

/** The two entity lists stored for one tools/call: what it asked for and what it returned. */
export function mcpCallEntities(args, payload) {
  return {
    arg_entities: extractEntities(args ?? {}, MCP_ENTITY_CAP),
    result_entities: extractEntities(payload ?? null, MCP_ENTITY_CAP),
  };
}

/** An entity list as stored in D1 (a JSON string) or as an array -> a clean array of tokens. */
export function parseEntityList(v) {
  let arr = v;
  if (typeof v === 'string') {
    try { arr = JSON.parse(v); } catch { arr = []; }
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    const t = entityToken(typeof x === 'string' ? x : String(x ?? ''));
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export const MCP_SESSION_DEFINITIONS = {
  dependent: 'a tools/call in this session passed an argument (a model slug, source name, venue or model id) that had appeared in the result of an EARLIER tools/call in the same session: the client used what the board returned. A session is dependent when at least one of its calls did.',
  independent: 'no tools/call in this session passed an argument that had appeared in an earlier result in that session: a list or a probe. A call with no arguments (diem, price_index) is independent.',
  unknown: 'a session with no post-v22 entity data (it opened before v22 instrumentation, made no tools/call, or its calls carried no entity token), or a call with no entity data or no session id to order it in. Unknown is never counted as independent.',
  unattributed_calls: 'tools/call messages with no Mcp-Session-Id the server knew (none sent, or an id no initialize here issued): they cannot be ordered into a session, so they are never classified.',
  rule: 'an entity is a lowercase slug-shaped token (a-z0-9._:/- , 3-60 chars, at least one letter, not a date, URL, hex address or field name) taken from a tools/call argument or from its result payload, at most 40 per call and side; calls are ordered by their stored row id within the same session id; a token matches exactly. Only calls inside the 14-day window are compared. A repeated identical call also matches, because its argument is in the earlier result. Calls before v22 carry no entity data and are unknown, never independent.',
};

/** One short plain-text line for the counts (the same numbers, in words). */
export function mcpSessionsLine(sessions, calls) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const total = n(sessions?.total);
  const un = n(calls?.unattributed ?? sessions?.unattributed_calls);
  if (!total) {
    return un
      ? `no identified MCP session in the last 14 days; ${un} call${un === 1 ? '' : 's'} carried no session id the server knew`
      : 'no MCP session has called a tool in the last 14 days';
  }
  const unknown = n(sessions.unknown);
  // why a session is unknown: it has no mcp_calls rows (before v22, or no tools/call) or its rows
  // carry no entity token at all. Spelled out only when the caller supplies the split
  const pre = n(sessions.unknown_pre_v22);
  const nod = n(sessions.unknown_no_data);
  let why = '';
  if (unknown) {
    if (pre && nod) why = ' (before v22 instrumentation or no entity data)';
    else if (nod) why = ' (no entity data stored)';
    else if (pre) why = ' (before v22 instrumentation)';
  }
  let line = `${total} session${total === 1 ? '' : 's'}: ${n(sessions.dependent)} dependent, ${n(sessions.independent)} independent, ${unknown} unknown${why}`;
  if (un) line += `; ${un} call${un === 1 ? '' : 's'} carried no session id the server knew`;
  return line;
}

/** Classify the sessions seen in the window from the mcp_calls rows (post-v22, with entities) and
 *  the mcp_sessions rows (every session id the server issued, including pre-v22 ones).
 *  callRows: [{ id, day, session_id, client, tool, arg_entities, result_entities, result_ok }]
 *  sessionRows: [{ session_id, day, client }]
 *  Returns { sessions: [{ session_id, client, verdict, calls, dependent_calls, first_day, last_day }],
 *            calls: { dependent, independent, unattributed, instrumented }, instrumented_from }. */
export function classifyMcpSessions(callRows = [], sessionRows = []) {
  const sessions = new Map();
  const open = (id, client, day) => ({
    session_id: id, client: String(client ?? ''), instrumented: false, calls: 0, dependent_calls: 0,
    nodata_calls: 0, dependent: false, seen: new Set(), first_day: day ?? null, last_day: day ?? null,
  });
  for (const s of Array.isArray(sessionRows) ? sessionRows : []) {
    const id = String(s?.session_id ?? '').trim();
    if (!id) continue;
    const day = typeof s?.day === 'string' ? s.day : null;
    const cur = sessions.get(id);
    if (!cur) sessions.set(id, open(id, s?.client, day));
    else if (String(s?.client ?? '')) cur.client = String(s.client);
  }
  const rows = (Array.isArray(callRows) ? callRows : [])
    .map((r, i) => ({
      i,
      id: Number.isFinite(Number(r?.id)) ? Number(r.id) : i,
      day: typeof r?.day === 'string' ? r.day : null,
      session_id: String(r?.session_id ?? '').trim(),
      client: String(r?.client ?? ''),
      tool: String(r?.tool ?? ''),
      arg_entities: parseEntityList(r?.arg_entities),
      result_entities: parseEntityList(r?.result_entities),
    }))
    .sort((a, b) => a.id - b.id || a.i - b.i);
  let dependent = 0;
  let independent = 0;
  let unattributed = 0;
  let nodata = 0;
  let instrumented = 0;
  let instrumented_from = null;
  for (const r of rows) {
    if (r.day && (!instrumented_from || r.day < instrumented_from)) instrumented_from = r.day;
    // a row carries something to compare only when at least one side gave an entity token
    const hasData = r.arg_entities.length > 0 || r.result_entities.length > 0;
    if (hasData) instrumented += 1;
    // UNATTRIBUTED: no session id at all, or an id the server never issued (its client label is
    // 'unattributed' — a client can never name itself that). Either way the call cannot be ordered
    // inside a real session, so it is counted apart and never classified dependent/independent.
    if (!r.session_id || r.client === UNATTRIBUTED) { unattributed += 1; continue; }
    let s = sessions.get(r.session_id);
    if (!s) { s = open(r.session_id, r.client, r.day); sessions.set(r.session_id, s); }
    if (r.client && !s.client) s.client = r.client;
    s.calls += 1;
    if (r.day && (!s.first_day || r.day < s.first_day)) s.first_day = r.day;
    if (r.day && (!s.last_day || r.day > s.last_day)) s.last_day = r.day;
    // a stored call with no entity token on either side (an error answer, an argument with no slug)
    // tells us nothing: it is UNKNOWN, never independent, and it does not instrument its session
    if (!hasData) { s.nodata_calls += 1; nodata += 1; continue; }
    s.instrumented = true;
    // an argument entity that appeared in an EARLIER call's result in this session: a conversation.
    // Checked BEFORE this call's own result is added, so a call that returns what it was asked for
    // (get_model_price answers with the slug it was given) never makes itself dependent.
    const hit = r.arg_entities.some((e) => s.seen.has(e));
    if (hit) { s.dependent = true; s.dependent_calls += 1; dependent += 1; } else { independent += 1; }
    for (const e of r.result_entities) s.seen.add(e);
  }
  const list = [];
  for (const s of sessions.values()) {
    list.push({
      session_id: s.session_id,
      client: s.client,
      verdict: !s.instrumented ? 'unknown' : (s.dependent ? 'dependent' : 'independent'),
      // why an unknown session is unknown: no stored call rows at all (before v22, or no tools/call)
      // vs stored rows that carried no entity token
      unknown_reason: s.instrumented ? null : (s.calls > 0 ? 'no_entity_data' : 'pre_v22'),
      calls: s.calls,
      dependent_calls: s.dependent_calls,
      nodata_calls: s.nodata_calls,
      first_day: s.first_day,
      last_day: s.last_day,
    });
  }
  list.sort((a, b) => (b.calls - a.calls) || String(a.session_id).localeCompare(String(b.session_id)));
  return {
    sessions: list,
    calls: { dependent, independent, unattributed, instrumented },
    nodata,
    row_count: rows.length,
    instrumented_from,
  };
}

/** The mcp_tool_calls.session / .calls / .sessions_line / .definitions block of /api/usage.
 *  totalCalls is the tools/call total from request_log for the same window: any call it counts
 *  that has no mcp_calls row (before v22, an invalid tool name, a failed write) is UNKNOWN, never
 *  independent, so dependent + independent + unknown always equals the tools/call total. */
export function mcpSessionSummary({ callRows = [], sessionRows = [], totalCalls = 0 } = {}) {
  const c = classifyMcpSessions(callRows, sessionRows);
  const byClient = {};
  let sDep = 0;
  let sInd = 0;
  let sUnk = 0;
  let sUnkPre = 0;
  let sUnkNodata = 0;
  for (const s of c.sessions) {
    if (s.verdict === 'dependent') sDep += 1;
    else if (s.verdict === 'independent') sInd += 1;
    else {
      sUnk += 1;
      if (s.unknown_reason === 'no_entity_data') sUnkNodata += 1;
      else sUnkPre += 1;
    }
    const key = s.client || UNATTRIBUTED;
    if (!byClient[key]) byClient[key] = { dependent: 0, independent: 0, unknown: 0 };
    byClient[key][s.verdict] += 1;
  }
  const byClientSorted = {};
  for (const k of Object.keys(byClient).sort((a, b) => {
    const ta = byClient[a].dependent + byClient[a].independent + byClient[a].unknown;
    const tb = byClient[b].dependent + byClient[b].independent + byClient[b].unknown;
    return tb - ta || a.localeCompare(b);
  })) byClientSorted[k] = byClient[k];
  // the tools/call total from request_log is the baseline; if the call rows outnumber it (a
  // request_log write that failed), the rows win, so total = dependent + independent + unknown
  // always holds and unknown is never negative
  // the tools/call total from request_log is the baseline; if the stored call rows outnumber it (a
  // request_log write that failed), the rows win — every stored row is one tools/call — so
  // total = dependent + independent + unknown always holds and unknown is never negative
  const counted = c.calls.dependent + c.calls.independent;
  const logged = Number.isFinite(Number(totalCalls)) && Number(totalCalls) > 0 ? Number(totalCalls) : 0;
  const total = Math.max(logged, c.row_count);
  const sessions = {
    total: c.sessions.length,
    dependent: sDep,
    independent: sInd,
    unknown: sUnk,
    unknown_pre_v22: sUnkPre,
    unknown_no_data: sUnkNodata,
    unattributed_calls: c.calls.unattributed,
    instrumented: sDep + sInd,
    instrumented_from: c.instrumented_from,
    by_client: byClientSorted,
  };
  const calls = {
    total,
    dependent: c.calls.dependent,
    independent: c.calls.independent,
    // a call with no entity data (before v22), no session id, or an id the server never issued
    // cannot be classified: unknown
    unknown: Math.max(0, total - counted),
    unattributed: c.calls.unattributed,
    instrumented: c.calls.instrumented,
  };
  return {
    sessions,
    calls,
    sessions_line: mcpSessionsLine(sessions, calls),
    definitions: MCP_SESSION_DEFINITIONS,
  };
}

/** The block /api/usage returns when the mcp_calls table could not be read: an error, never zeros. */
export function mcpSessionUnavailable(reason = 'mcp_calls could not be read') {
  const none = null;
  return {
    sessions: { unavailable: true, reason, total: none, dependent: none, independent: none, unknown: none, unknown_pre_v22: none, unknown_no_data: none, unattributed_calls: none, instrumented: none, instrumented_from: none, by_client: {} },
    calls: { unavailable: true, reason, total: none, dependent: none, independent: none, unknown: none, unattributed: none, instrumented: none },
    sessions_line: `session dependency unavailable: ${reason}`,
    definitions: MCP_SESSION_DEFINITIONS,
  };
}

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
const KNOWN_API = new Set(['prices', 'prices.csv', 'model', 'changes', 'alerts', 'movers', 'cheapest', 'history', 'watchlist', 'diem', 'antseed', 'surplus', 'stats', 'health', 'board', 'usage', 'gaps', 'sellers', 'leaderboard', 'index', 'finding', 'spread']);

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
  // v30: the venue leaderboard page keeps its own name as a page view
  if (p === '/leaderboard') return { path: '/leaderboard', path_group: 'page' };
  // v31: the inference price index page keeps its own name as a page view
  if (p === '/index') return { path: '/index', path_group: 'page' };
  // v33: the day's named finding page keeps its own name as a page view
  if (p === '/finding') return { path: '/finding', path_group: 'page' };
  // v38: the price-history page keeps its own name as a page view
  if (p === '/history') return { path: '/history', path_group: 'page' };
  // v40: the venue spread page keeps its own name as a page view
  if (p === '/spread') return { path: '/spread', path_group: 'page' };
  const m = /^\/(?:m|model)\/([^/]+)$/.exec(p);
  if (m) {
    let slug = m[1];
    try { slug = decodeURIComponent(slug); } catch { /* keep raw */ }
    return { path: SAFE_SEG.test(slug) ? `/m/${slug.toLowerCase()}` : '/m/*', path_group: 'page' };
  }
  if (p === '/mcp') return { path: '/mcp', path_group: 'mcp' };
  // v14: the MCP server card keeps its own path (counted in `other`, like the chart embeds)
  if (p === '/.well-known/mcp.json' || p === '/.well-known/mcp/server-card.json') return { path: p, path_group: 'other' };
  // v29: the directory discovery pair keeps its own path too (counted in `other`, never a page view)
  if (p === '/.well-known/ai-catalog.json' || p === '/mcp/server-card') return { path: p, path_group: 'other' };
  // v43: the PulseMCP-style MCP server card (the AI Catalog entry's target) keeps its own path too
  if (p === '/.well-known/mcp-server-card.json') return { path: p, path_group: 'other' };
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
  // v27: the per-model finding card /card/model/<slug>.png|svg counts as a card hit (not `other`),
  // under its own bounded path (/card/model/<slug>.png) so a hit list can show which models were drawn
  const mcard = /^\/card\/model\/([^/]+)$/.exec(p); // with or without .png/.svg
  if (mcard) {
    const f = mcard[1];
    return { path: SAFE_SEG.test(f) ? `/card/model/${f.toLowerCase()}` : '/card/model/*', path_group: 'card' };
  }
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
  // v47: one UTC day's tool calls, from the SAME day rows the day row reports (so the two can never
  // disagree about a day). toolRows above are the whole 14-day window, which is what 2027-01-01's
  // "7 in the day row vs 45 in the block" was: the block's total is the window, the row is the day.
  const toolSum = tools.reduce((s, t) => s + t.calls, 0);
  const windowDayToolCalls = dayArr.reduce((s, d) => s + num(d.mcp_tool_calls), 0);
  // the day rows are the canonical per-day count: when they carry mcp_tool rows they bound the
  // window total (the tools list is capped at 20 names); with no day rows at all (a partial read
  // in a test fixture) the listed tools are all we have
  const mcpToolTotal = Math.max(toolSum, windowDayToolCalls);
  const todayToolTotal = num(todayRec.mcp_tool_calls);
  const todayToolsKnown = Array.isArray(input?.todayToolRows);
  const todayTools = (todayToolsKnown ? input.todayToolRows : [])
    .map((r) => ({ tool: String(r?.tool ?? r?.path ?? ''), calls: num(r?.hits) }))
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
  // v22: conversation vs list — from the mcp_calls rows (arg_entities / result_entities per call)
  // and the mcp_sessions rows. A missing key is an empty read (no such rows); an explicit null is
  // an unreadable table, which is an error, never a page of zeros.
  const has = (k) => Object.prototype.hasOwnProperty.call(input ?? {}, k);
  const callRowsIn = has('callRows') ? input.callRows : [];
  const sessionRowsIn = has('sessionRows') ? input.sessionRows : [];
  const mcpSessions = callRowsIn === null
    ? mcpSessionUnavailable('mcp_calls could not be read')
    : mcpSessionSummary({
      callRows: Array.isArray(callRowsIn) ? callRowsIn : [],
      sessionRows: Array.isArray(sessionRowsIn) ? sessionRowsIn : [],
      totalCalls: mcpToolTotal,
    });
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
      // v47: the same per-day tool call count as days[today].mcp_tool_calls (one UTC day), so the
      // today block never has to be read from the 14-day window figure in mcp_tool_calls.total
      mcp_tool_calls: todayRec.mcp_tool_calls,
      top_paths: topPaths,
      top_referers: refs(input?.refererTodayRows),
    },
    top_referers_14d: refs(input?.refererRangeRows),
    mcp_tool_calls: {
      // v47: scope is spelled out because total/tools cover the whole 14-day window, never one
      // day: sum(days[].mcp_tool_calls) = total, and today (one UTC day) = days[today].mcp_tool_calls
      // = today.mcp_tool_calls. For a single day read today.total, today.by_tool or the day row.
      total: mcpToolTotal,
      scope: MCP_TOOL_CALLS_SCOPE,
      window_days: dayList.length,
      window_from: dayList[0] ?? null,
      window_to: dayList[dayList.length - 1] ?? null,
      day: today,
      today: { day: today, total: todayToolTotal, by_tool: todayToolsKnown ? todayTools : null },
      tools_total: toolSum,
      note: MCP_TOOL_CALLS_NOTE,
      tools,
      // v19: client -> { tool -> calls }, from the Mcp-Session-Id the tools/call carried. A call
      // with no known session is 'unattributed' (never guessed); unattributed is its call count.
      by_client: byClientSorted,
      unattributed,
      // v22: did a client use what a call returned? sessions {total, dependent, independent,
      // unknown, unattributed_calls} and calls {total, dependent, independent, unknown}, a plain
      // sentence for the same numbers, and the definitions the counts rest on
      sessions: mcpSessions.sessions,
      calls: mcpSessions.calls,
      sessions_line: mcpSessions.sessions_line,
      definitions: mcpSessions.definitions,
    },
    mcp_methods: { total: methods.reduce((s, m) => s + m.calls, 0), methods },
    mcp_clients: { total: clients.reduce((s, c) => s + c.calls, 0), clients },
    note: USAGE_NOTE,
  };
}
