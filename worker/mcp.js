// worker/mcp.js — v11: the Model Context Protocol (MCP) endpoint for AI agents.
// Pure envelope + tool catalogue: JSON-RPC 2.0 over HTTP POST (Streamable HTTP transport, JSON
// responses only — no SSE), tool JSON Schemas, and the GET /mcp description. The tool bodies live
// in worker/index.js, where the board data functions and the 10-minute cache are.
//
// Transport rules (MCP 2025-06-18 Streamable HTTP, JSON-only):
//   POST /mcp   one JSON-RPC message or a batch array; a request gets one JSON object back, a
//               notification (no id, e.g. notifications/initialized) gets HTTP 202 with no body
//   GET  /mcp   a small JSON (or HTML when Accept: text/html) description of the endpoint + tools
//   errors      -32700 parse error, -32600 invalid request, -32601 unknown method, -32602 bad params
// A bad tool name or bad tool args is a tools/call RESULT with isError:true (an honest message),
// not a protocol error; a failed upstream read inside a tool is `unavailable: true`, never 0.

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_SERVER_INFO = { name: 'inference-price-board', version: '1.0.0' };

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

export const MCP_INSTRUCTIONS =
  'Live AI inference prices in USD per 1M tokens for the same model on Venice, OpenRouter, AntSeed and Surplus Intelligence, plus DIEM supply/staked counts (never a price). Every read is live with a 10-minute cache. A failed upstream read is reported as unavailable (null), never 0. blended = 0.75 x input + 0.25 x output. No key required.';

/** The tools an MCP client sees at tools/list. 5 tools, each with a JSON Schema inputSchema. */
export const MCP_TOOLS = [
  {
    name: 'get_model_price',
    description:
      'What one AI model costs per 1M tokens on every source: Venice, OpenRouter, AntSeed and Surplus Intelligence (reference price, lowest listed provider, and the live spot best ask), with each source input/output/blended price, the cheapest source, the priciest, the % gap, prompt-cache prices where listed, and per-row freshness (each source read time, oldest source + age, stale sources). A free ($0) listing is flagged and kept out of cheapest and gap. Give a model slug or name, e.g. "gemini-4-carbon" or "Gemini 4 Carbon"; a Venice id or an OpenRouter id (google/gemini-4-carbon) also resolves. An unknown model says "not found" — never a zero.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'model slug or name, e.g. gemini-4-carbon or "Gemini 4 Carbon" (a Venice id or an OpenRouter id like google/gemini-4-carbon also resolves)' },
        slug: { type: 'string', description: 'alias of model: a model slug, e.g. gemini-4-carbon' },
      },
      anyOf: [{ required: ['model'] }, { required: ['slug'] }],
    },
  },
  {
    name: 'cheapest_models',
    description:
      'Matched, priced models ranked by the cheapest blended price any source offers (USD per 1M tokens, blended = 0.75 x input + 0.25 x output), with the winning source, each venue price and the per-row freshness. Optional: n (1-50, default 10), max_price (only models whose cheapest blended price is at or below it), modality (the board tracks text models only). Free ($0) listings are never ranked.',
    inputSchema: {
      type: 'object',
      properties: {
        n: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'how many models to return (1-50, default 10)' },
        max_price: { type: 'number', minimum: 0, description: 'only models whose cheapest blended price is at or below this, USD per 1M tokens' },
        modality: { type: 'string', enum: ['text'], default: 'text', description: "the board tracks text models only; 'text' is the only modality" },
      },
    },
  },
  {
    name: 'price_changes',
    description:
      "One UTC day's price changes across every stored day snapshot: each changed price with slug, model name, source, field (input/output), the old and new USD per 1M, the % change and the direction (up/down), plus models added or removed, DIEM counts and the per-source compared/unavailable status. Optional date (YYYY-MM-DD) picks a stored day; default is today against the previous stored day. A day with nothing changed says \"no changes\"; a day with no stored snapshot says unavailable, with the days that are stored — never a fake zero.",
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'UTC day YYYY-MM-DD to diff against the previous stored day; default today' },
      },
    },
  },
  {
    name: 'price_index',
    description:
      "Today's daily inference price index row and how it moved against yesterday: median and average % gap between the cheapest and priciest source across matched models, matched model count (split all-fresh / stale-flagged), free rows, which source is cheapest how often (source wins), the lowest and median cheapest blended price, DIEM staked, priced model counts per source, whether the Surplus live spot market was in the row (spot_ok), the delta vs yesterday, and up to 60 stored daily rows. A failed source is null, never 0.",
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'diem',
    description:
      'DIEM on Base as counts only: total supply, total staked, the % staked, whether the read is live or a stale last-good read (with its age), and the staked-over-time series from stored daily snapshots. Never a token price.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

export const MCP_TOOL_NAMES = MCP_TOOLS.map((t) => t.name);

/** The protocol version to answer with: the client's if this server speaks it, else the latest. */
export function negotiateProtocol(clientVersion) {
  const v = typeof clientVersion === 'string' ? clientVersion.trim() : '';
  return MCP_PROTOCOL_VERSIONS.includes(v) ? v : MCP_PROTOCOL_VERSION;
}

export const jsonRpcResult = (id, result) => ({ jsonrpc: '2.0', id: id ?? null, result });

export function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

/** A tools/call success result: one text content block holding the JSON payload. */
export const toolContent = (payload) => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }],
});

/** A tools/call failure result (bad tool name, bad args, unknown model): isError:true + an honest
 *  message in the same text block shape, never a zero. */
export function toolError(message, extra = null) {
  const payload = { error: String(message ?? 'tool failed'), ...(extra && typeof extra === 'object' ? extra : {}) };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }],
    isError: true,
  };
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** Handle ONE JSON-RPC message. Returns { notification: true } for a notification (HTTP 202, no
 *  body) or { response } for a JSON-RPC response object. `ctx.callTool(name, args)` returns an MCP
 *  tool result ({ content, isError? }); ctx.protocolVersion is used by initialize only. */
export async function mcpHandleMessage(msg, ctx = {}) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { response: jsonRpcError(null, RPC_INVALID_REQUEST, 'Invalid Request: a JSON-RPC 2.0 object is required') };
  }
  const hasId = hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  if (hasId && typeof msg.id !== 'string' && typeof msg.id !== 'number') {
    return { response: jsonRpcError(null, RPC_INVALID_REQUEST, 'Invalid Request: id must be a string or a number') };
  }
  // a JSON-RPC response sent by the client (a result or error, no method): accepted and ignored
  if (typeof msg.method !== 'string') {
    if (hasOwn(msg, 'result') || hasOwn(msg, 'error')) return { notification: true, accepted: true };
    return { response: jsonRpcError(id, RPC_INVALID_REQUEST, 'Invalid Request: method must be a string') };
  }
  if (msg.jsonrpc !== '2.0') {
    return { response: jsonRpcError(id, RPC_INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"') };
  }
  const method = msg.method;
  // every notification (no id, or a notifications/* method) is accepted with 202 and no body
  if (method.startsWith('notifications/')) return { notification: true, accepted: true };
  if (!hasId) return { notification: true, accepted: true };
  const params = msg.params;

  if (method === 'initialize') {
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: initialize params must be an object') };
    }
    const result = {
      protocolVersion: negotiateProtocol(params?.protocolVersion ?? ctx.protocolVersion),
      serverInfo: MCP_SERVER_INFO,
      capabilities: { tools: {} },
      instructions: MCP_INSTRUCTIONS,
    };
    return { response: jsonRpcResult(id, result) };
  }
  if (method === 'ping') return { response: jsonRpcResult(id, {}) };
  if (method === 'tools/list') {
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/list takes an object (or nothing)') };
    }
    return { response: jsonRpcResult(id, { tools: MCP_TOOLS }) };
  }
  if (method === 'tools/call') {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/call needs { name, arguments }') };
    }
    if (typeof params.name !== 'string' || !params.name.trim()) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/call needs a tool name') };
    }
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
    if (typeof args !== 'object' || Array.isArray(args)) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/call arguments must be an object') };
    }
    if (typeof ctx.callTool !== 'function') {
      return { response: jsonRpcError(id, RPC_INTERNAL_ERROR, 'Internal error: no tool runner') };
    }
    try {
      const result = await ctx.callTool(params.name.trim(), args);
      if (result && Array.isArray(result.content)) return { response: jsonRpcResult(id, result) };
      return { response: jsonRpcResult(id, toolContent(result ?? null)) };
    } catch (e) {
      if (e && e.rpcCode) return { response: jsonRpcError(id, e.rpcCode, String(e.message ?? e)) };
      return { response: jsonRpcResult(id, toolError(String(e?.message ?? e))) };
    }
  }
  return { response: jsonRpcError(id, RPC_METHOD_NOT_FOUND, `Method not found: ${method}`, { supported: ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'] }) };
}

/** Handle a whole POST body (one message or a batch array). Returns { status, body } where body is
 *  a JSON-RPC response object/array, or null for a notification-only request (202, no body). */
export async function mcpHandleBody(rawBody, ctx = {}) {
  let parsed;
  try {
    parsed = JSON.parse(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody));
  } catch {
    return { status: 400, body: jsonRpcError(null, RPC_PARSE_ERROR, 'Parse error: the body is not valid JSON') };
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { status: 400, body: jsonRpcError(null, RPC_INVALID_REQUEST, 'Invalid Request: empty batch') };
    }
    const out = [];
    for (const m of parsed) {
      const r = await mcpHandleMessage(m, ctx);
      if (r && r.response) out.push(r.response);
    }
    if (!out.length) return { status: 202, body: null };
    return { status: 200, body: out };
  }
  const r = await mcpHandleMessage(parsed, ctx);
  if (r.notification) return { status: 202, body: null };
  const code = r.response?.error?.code;
  // a parse-level / malformed-object error is an HTTP 400 with the JSON-RPC error body
  const status = code === RPC_PARSE_ERROR || code === RPC_INVALID_REQUEST ? 400 : 200;
  return { status, body: r.response };
}

/** GET /mcp as JSON: what the endpoint is, how to call it and every tool. */
export function mcpDescription(origin = '') {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const endpoint = `${base}/mcp`;
  return {
    name: MCP_SERVER_INFO.name,
    description: 'Inference price board MCP endpoint: live AI inference prices per 1M tokens across Venice, OpenRouter, AntSeed and Surplus Intelligence, the daily price index, the day\'s price changes, and DIEM supply/staked counts. No key.',
    endpoint,
    transport: 'Streamable HTTP, JSON responses only (no SSE): POST one JSON-RPC 2.0 message or a batch array to this URL; GET returns this description',
    protocolVersion: MCP_PROTOCOL_VERSION,
    protocol_versions_supported: MCP_PROTOCOL_VERSIONS,
    methods: ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'],
    tools: MCP_TOOLS,
    tool_names: MCP_TOOL_NAMES,
    http: {
      post: 'JSON-RPC 2.0 request(s); a request returns one JSON object (a batch returns an array in order); a notification (e.g. notifications/initialized) returns HTTP 202 with no body',
      get: 'this description (JSON; HTML when Accept includes text/html)',
      cors: '*',
      errors: {
        '-32700': 'parse error (HTTP 400)',
        '-32600': 'invalid request (HTTP 400)',
        '-32601': 'unknown method',
        '-32602': 'bad params (e.g. tools/call with no tool name)',
        '-32603': 'internal error',
      },
      tool_errors: 'a bad tool name, bad args or an unknown model is a tools/call result with isError:true and an honest message, never a zero',
    },
    examples: {
      initialize: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'your-agent', version: '1.0.0' } } },
      initialized: { jsonrpc: '2.0', method: 'notifications/initialized' },
      tools_list: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      tools_call: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } },
      curl: `curl -s -X POST ${endpoint} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cheapest_models","arguments":{"n":5}}}'`,
    },
    board: `${base}/`,
    llms_txt: `${base}/llms.txt`,
    units: 'every price is USD per 1M tokens; blended = 0.75 x input + 0.25 x output; a failed read is null (unavailable), never 0',
    no_key: true,
    note: 'Read-only. Nothing here is investment advice; DIEM is counts only, never a price.',
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** GET /mcp for a browser (Accept: text/html): the same description as a small self-contained page. */
export function mcpDescriptionHtml(origin = '') {
  const d = mcpDescription(origin);
  const base = String(origin ?? '').replace(/\/+$/, '');
  const toolRows = d.tools.map((t) => `<div class="panel">
  <h2 class="mono">${esc(t.name)}</h2>
  <p>${esc(t.description)}</p>
  <pre>${esc(JSON.stringify(t.inputSchema, null, 1))}</pre>
</div>`).join('\n');
  const example = JSON.stringify(d.examples.tools_call);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP for agents — inference price board</title>
<meta name="description" content="MCP endpoint for the inference price board: live AI inference prices per 1M tokens across Venice, OpenRouter, AntSeed and Surplus Intelligence over JSON-RPC 2.0.">
<style>:root{--bg:#0e1116;--panel:#161b22;--panel2:#1c232c;--line:#2a3340;--txt:#e6edf3;--dim:#93a1b1;--accent2:#79c0ff}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{padding:14px 12px 40px;max-width:760px;margin:0 auto}
h1{font-size:21px;line-height:1.2;margin:2px 0 6px}h2{font-size:15px;margin:0 0 6px}
a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
.muted{color:var(--dim)}.tiny{font-size:12px}
.mono,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
pre{overflow-x:auto;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:8px;margin:6px 0 0}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;margin-top:10px}
footer{margin-top:26px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}</style>
</head>
<body>
<p class="tiny"><a href="/">← price board</a> · <a href="/stats">statistics</a> · <a href="/changes">changes</a> · <a href="/calculator">calculator</a> · <a href="/llms.txt">llms.txt</a></p>
<h1>MCP for agents</h1>
<p class="muted">This URL is a Model Context Protocol server over JSON-RPC 2.0 (Streamable HTTP, JSON responses, no SSE). Point an MCP client at <span class="mono">${esc(d.endpoint)}</span> and it can ask the price board directly: what a model costs on each venue, the cheapest models, the day's price changes, the daily index and DIEM counts. No key, CORS <span class="mono">*</span>.</p>
<div class="panel">
  <h2>Call it with curl</h2>
  <pre>${esc(d.examples.curl)}</pre>
  <p class="tiny muted">POST one JSON-RPC 2.0 message (or a batch array). A notification such as notifications/initialized gets HTTP 202 with no body. GET (this page) returns the description as JSON unless a browser asks for HTML.</p>
</div>
<div class="panel">
  <h2>Tools (${d.tools.length})</h2>
  <p class="tiny muted">${esc(d.tool_names.join(', '))}</p>
</div>
${toolRows}
<div class="panel">
  <h2>Example tools/call</h2>
  <pre>${esc(example)}</pre>
  <p class="tiny muted">Methods: ${esc(d.methods.join(', '))}. Errors: -32700 parse, -32600 invalid request, -32601 unknown method, -32602 bad params. A bad tool or bad args is a tools/call result with isError:true and an honest message. Protocol versions: ${esc(d.protocol_versions_supported.join(', '))}.</p>
</div>
<footer>
  <p>${esc(d.units)}. Read-only. Nothing here is investment advice; DIEM is counts only, never a price.</p>
  <p>JSON: <a href="/api/prices" class="mono">/api/prices</a> · <a href="/api/stats" class="mono">/api/stats</a> · <a href="/llms.txt" class="mono">/llms.txt</a> · board: <a href="${esc(base)}/">${esc(base)}/</a></p>
</footer>
</body>
</html>`;
}
