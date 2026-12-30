// v19 local end-to-end simulation of MCP session attribution.
//
// LIVE REPRODUCTION against app-runway (what call_api cannot show is a response header, so the
// live sequence pins the session id itself — the board accepts a client-chosen id on initialize):
//   1. POST https://app-runway.automato.workers.dev/mcp
//        headers: content-type: application/json, accept: application/json,
//                 mcp-session-id: automato-v19-verify-1
//        body:    {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":
//                 "2025-06-18","capabilities":{},"clientInfo":{"name":"automato-v19-verify","version":"1.0.0"}}}
//   2. POST the same URL with the SAME mcp-session-id header and body
//        {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"diem","arguments":{}}}
//   3. GET  https://app-runway.automato.workers.dev/api/usage?fresh=1
//        expect mcp_tool_calls.by_client["automato-v19-verify"].diem >= 1
// With curl (shows the header too):
//   curl -sD- -X POST https://app-runway.automato.workers.dev/mcp \
//     -H 'content-type: application/json' -H 'accept: application/json' \
//     -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"my-agent","version":"1.0.0"}}}'
//   # read the Mcp-Session-Id response header, then:
//   curl -s -X POST https://app-runway.automato.workers.dev/mcp \
//     -H 'content-type: application/json' -H 'accept: application/json' \
//     -H 'Mcp-Session-Id: <the id from step 1>' \
//     -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"diem","arguments":{}}}'
//   curl -s 'https://app-runway.automato.workers.dev/api/usage?fresh=1' | grep -A4 by_client
// A bogus id (e.g. Mcp-Session-Id: sffffffffffffffffffffffffffffffff) must land in by_client
// .unattributed, never crash and never create a client key.
//
// Local simulation of MCP session attribution.
// Runs the worker's fetch() with the shared verify fixtures (fake D1, stubbed upstreams) and walks
// the exact request sequence a real MCP client sends:
//   initialize (capture Mcp-Session-Id) -> notifications/initialized -> tools/call with the header
//   -> GET /api/usage -> mcp_tool_calls.by_client
// Plus the hostile cases: unknown/bogus session id, malformed session id, no session header at all,
// a batch that carries initialize + tools/call together, and a fresh isolate (D1 lookup path).
// Prints a table and exits non-zero on any failed check. Run: node test/mcp-session-sim.mjs
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

stubFetch();
const { default: worker } = await import('../worker/index.js');

const BASE = 'https://app-runway.example';
const env = { DB: fakeD1() };

const ctx = { waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})); } };
let waits = [];
const settle = async () => { await Promise.all(waits); waits = []; };

const call = async (path, init = {}) => {
  const res = await worker.fetch(new Request(BASE + path, init), env, ctx);
  const text = await res.text();
  await settle();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html/svg */ }
  return { res, status: res.status, text, body };
};

const mcpPost = async (payload, headers = {}) => call('/mcp', {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
  body: typeof payload === 'string' ? payload : JSON.stringify(payload),
});

const usage = async () => {
  const u = await call('/api/usage?fresh=1');
  return u.body;
};

const init = (name, id = 1) => ({
  jsonrpc: '2.0', id, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1.0.0' } },
});
const toolCall = (name, args = {}, id = 2) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
});

const checks = [];
const check = (label, ok, note = '') => { checks.push({ label, ok: !!ok, note }); };

// ── 1. the happy path a real client walks ────────────────────────────────────────────────────────
{
  const i = await mcpPost(init('Claude Code'));
  const sid = i.res.headers.get('mcp-session-id');
  check('initialize 200 + issues Mcp-Session-Id (s + 32 hex)', i.status === 200 && /^s[0-9a-f]{32}$/.test(sid ?? ''), `status:${i.status} sid:${sid}`);
  check('initialize exposes the header to browsers', (i.res.headers.get('access-control-expose-headers') ?? '').includes('Mcp-Session-Id'), i.res.headers.get('access-control-expose-headers') ?? '(none)');
  check('initialize result carries serverInfo', !!i.body?.result?.serverInfo, JSON.stringify(i.body?.result?.serverInfo ?? null).slice(0, 60));

  const note = await mcpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': sid });
  check('notification -> 202, empty body, session echoed', note.status === 202 && note.text === '' && note.res.headers.get('mcp-session-id') === sid, `status:${note.status} echoed:${note.res.headers.get('mcp-session-id') === sid}`);

  const c1 = await mcpPost(toolCall('diem'), { 'mcp-session-id': sid });
  const c2 = await mcpPost(toolCall('cheapest_models', { n: 2 }, 3), { 'mcp-session-id': sid });
  check('tools/call on the session -> 200 result', c1.status === 200 && !!c1.body?.result?.content, `status:${c1.status}`);
  check('tools/call echoes the session id back', c1.res.headers.get('mcp-session-id') === sid, c1.res.headers.get('mcp-session-id') ?? '(none)');
  check('second tools/call also 200', c2.status === 200 && !!c2.body?.result?.content, `status:${c2.status}`);

  const u = await usage();
  const bc = u?.mcp_tool_calls?.by_client ?? null;
  check('/api/usage has mcp_tool_calls.by_client', !!bc && typeof bc === 'object', JSON.stringify(bc));
  check('by_client keys the calls under the client name from clientInfo', !!bc?.['claude-code'] && bc['claude-code'].diem >= 1 && bc['claude-code'].cheapest_models >= 1, JSON.stringify(bc?.['claude-code'] ?? null));
  check('unattributed is a number and 0 when every call had a session', u.mcp_tool_calls.unattributed === 0, String(u.mcp_tool_calls.unattributed));
  const byClientTotal = Object.values(bc ?? {}).reduce((s, t) => s + Object.values(t).reduce((a, b) => a + b, 0), 0);
  check('by_client sums to mcp_tool_calls.total', byClientTotal === u.mcp_tool_calls.total, `${byClientTotal} vs ${u.mcp_tool_calls.total}`);
  check('the old fields are intact (tools list, mcp_clients, mcp_methods)', Array.isArray(u.mcp_tool_calls.tools) && u.mcp_tool_calls.tools.some((t) => t.tool === 'diem' && t.calls >= 1) && Array.isArray(u.mcp_clients.clients) && u.mcp_clients.clients.some((c) => c.client === 'claude-code') && Array.isArray(u.mcp_methods.methods), `tools:${u.mcp_tool_calls.tools?.length} clients:${u.mcp_clients.clients?.length} methods:${u.mcp_methods.methods?.length}`);
  check('mcp_tool attribution rows are NOT counted as extra requests', u.today.mcp_calls === 4, `mcp_calls:${u.today.mcp_calls} (expected 4: 1 init + 1 notif + 2 calls)`);
}

// ── 2. a bogus / unknown session id: unattributed, never a crash, never a guess ─────────────────
{
  const bogus = 'sffffffffffffffffffffffffffffffff';
  const r = await mcpPost(toolCall('price_index'), { 'mcp-session-id': bogus });
  check('unknown Mcp-Session-Id -> 200 with a real tool result', r.status === 200 && !!r.body?.result?.content, `status:${r.status}`);
  check('unknown Mcp-Session-Id is echoed back as sent', r.res.headers.get('mcp-session-id') === bogus, r.res.headers.get('mcp-session-id') ?? '(none)');
  const u = await usage();
  check('unknown session lands under unattributed', (u.mcp_tool_calls.by_client?.unattributed?.price_index ?? 0) >= 1 && u.mcp_tool_calls.unattributed >= 1, JSON.stringify(u.mcp_tool_calls.by_client?.unattributed ?? null));
  check('unknown session invents no client key', !Object.keys(u.mcp_tool_calls.by_client).some((k) => k === bogus || /^s[0-9a-f]{32}$/.test(k)), Object.keys(u.mcp_tool_calls.by_client).join(','));
}

// ── 3. no session header at all ─────────────────────────────────────────────────────────────────
{
  const r = await mcpPost(toolCall('get_model_price', { model: 'gemini-4-carbon' }));
  check('tools/call with no session header still works', r.status === 200 && !!r.body?.result?.content, `status:${r.status}`);
  check('no session header -> no Mcp-Session-Id issued on a non-initialize', !r.res.headers.get('mcp-session-id'), r.res.headers.get('mcp-session-id') ?? '(none)');
  const u = await usage();
  check('sessionless call is unattributed', (u.mcp_tool_calls.by_client?.unattributed?.get_model_price ?? 0) >= 1, JSON.stringify(u.mcp_tool_calls.by_client?.unattributed ?? null));
  // an unknown tool name is still counted (as 'invalid'), under the same unattributed label
  const bad = await mcpPost(toolCall('venues'));
  check('unknown tool name -> MCP tool error, never a crash', bad.status === 200 && bad.body?.result?.isError === true, `status:${bad.status} isError:${bad.body?.result?.isError}`);
  const u2 = await usage();
  check('unknown tool name is counted as invalid, under unattributed', (u2.mcp_tool_calls.by_client?.unattributed?.invalid ?? 0) >= 1, JSON.stringify(u2.mcp_tool_calls.by_client?.unattributed ?? null));
}

// ── 4. a malformed session id is ignored (never echoed, never stored) ───────────────────────────
{
  const bad = 'not a valid id!! <script>';
  const r = await mcpPost(toolCall('diem'), { 'mcp-session-id': bad });
  check('malformed session id -> 200, id not echoed', r.status === 200 && !r.res.headers.get('mcp-session-id'), `status:${r.status} echoed:${r.res.headers.get('mcp-session-id')}`);
  const i = await mcpPost(init('weird client'), { 'mcp-session-id': bad });
  const sid = i.res.headers.get('mcp-session-id');
  check('initialize with a malformed session id issues a fresh valid one', /^s[0-9a-f]{32}$/.test(sid ?? '') && sid !== bad, `sid:${sid}`);
  // and the client name is reduced to a safe label
  const c = await mcpPost(toolCall('diem', {}, 9), { 'mcp-session-id': sid });
  check('renamed client tools/call 200', c.status === 200, `status:${c.status}`);
  const u = await usage();
  check('a client name with punctuation is reduced to a safe label', !!u.mcp_tool_calls.by_client['weird-client'], Object.keys(u.mcp_tool_calls.by_client).join(','));
}

// ── 5. one isolate, a second one (the D1 lookup path: no in-memory cache) ───────────────────────
{
  const i = await mcpPost(init('mcp-remote'));
  const sid = i.res.headers.get('mcp-session-id');
  await mcpPost(toolCall('price_changes', { date: '2026-12-30' }), { 'mcp-session-id': sid });
  // a fresh worker module = a fresh isolate: the session cache is empty, the lookup must hit D1
  const { default: worker2 } = await import('../worker/index.js?fresh=sim');
  const ctx2 = { waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})); } };
  const r2 = await worker2.fetch(new Request(BASE + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'mcp-session-id': sid },
    body: JSON.stringify(toolCall('diem', {}, 4)),
  }), env, ctx2);
  await r2.text();
  await settle();
  const u = await usage();
  check('a fresh isolate attributes the call from D1 mcp_sessions', (u.mcp_tool_calls.by_client?.['mcp-remote']?.diem ?? 0) >= 1 && (u.mcp_tool_calls.by_client?.['mcp-remote']?.price_changes ?? 0) >= 1, JSON.stringify(u.mcp_tool_calls.by_client?.['mcp-remote'] ?? null));
  check('the session id is stored in D1 mcp_sessions', env.DB.sessions.has(sid), `sessions:${env.DB.sessions.size}`);
}

// ── 6. a batch that carries initialize + tools/call together ────────────────────────────────────
{
  const r = await mcpPost([init('batch-client', 1), toolCall('diem', {}, 2)]);
  const sid = r.res.headers.get('mcp-session-id');
  check('batch initialize+tools/call -> 200 and issues a session', r.status === 200 && /^s[0-9a-f]{32}$/.test(sid ?? ''), `status:${r.status} sid:${sid}`);
  const u = await usage();
  check('a batched initialize attributes its own tools/call to the named client', (u.mcp_tool_calls.by_client?.['batch-client']?.diem ?? 0) >= 1, JSON.stringify(u.mcp_tool_calls.by_client?.['batch-client'] ?? null));
}

// ── 7. initialize with a session id the client chose (reconnect keeps the same session) ─────────
{
  const chosen = 'my-session-1';
  const i = await mcpPost(init('reconnect-client'), { 'mcp-session-id': chosen });
  check('initialize with a valid client-chosen id keeps it', i.res.headers.get('mcp-session-id') === chosen, i.res.headers.get('mcp-session-id') ?? '(none)');
  const c = await mcpPost(toolCall('diem', {}, 5), { 'mcp-session-id': chosen });
  check('call on the kept session is 200', c.status === 200, `status:${c.status}`);
  const u = await usage();
  check('the client-chosen session is attributed', (u.mcp_tool_calls.by_client?.['reconnect-client']?.diem ?? 0) >= 1, JSON.stringify(u.mcp_tool_calls.by_client?.['reconnect-client'] ?? null));
}

// ── 8. the endpoint stays healthy after all of the above ─────────────────────────────────────────
{
  const h = await call('/api/health');
  check('/api/health still 200 after the session traffic', h.status === 200, `status:${h.status}`);
  const u = await usage();
  check('by_client keys are sorted by total calls, tools by calls', (() => {
    const keys = Object.keys(u.mcp_tool_calls.by_client);
    const totals = keys.map((k) => Object.values(u.mcp_tool_calls.by_client[k]).reduce((a, b) => a + b, 0));
    return totals.every((t, i) => i === 0 || totals[i - 1] >= t);
  })(), Object.keys(u.mcp_tool_calls.by_client).join(','));
}

let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
  console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.note ? `  [${c.note}]` : ''}`);
}
console.log(`\n${checks.length - failed} ok, ${failed} fail`);
if (failed) process.exitCode = 1;
