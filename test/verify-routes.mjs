// node test/verify-routes.mjs — a v17 deploy check, run by hand (NOT part of `npm test`).
//
// Boots worker/index.js against the same stubbed upstreams and in-memory D1 that test/worker.test.mjs
// uses (imported from test/verify-fixtures.mjs), then calls EVERY route the board serves and prints
// one line per route: status, content-type, and the v17 checks (shared shell, nav, active page,
// breadcrumb) plus JSON parse for the API routes. Exits 1 if any check fails.
//
//   node test/verify-routes.mjs            # all routes
//   node test/verify-routes.mjs --quiet    # only failures + the summary

import { fakeD1, stubFetch, VENICE, OPENROUTER, ANTSEED_PRICES, ANTSEED_SUMMARY, ANTSEED_SELLERS, SURPLUS_PRICES, SURPLUS_MARKETS, DIEM_SUPPLY_HEX, DIEM_STAKED_HEX } from './verify-fixtures.mjs';

const quiet = process.argv.includes('--quiet');
stubFetch(); // every upstream answers from the shared fixtures (no network)

const worker = (await import('../worker/index.js')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };

const results = [];
const push = (r) => results.push(r);

const get = async (path, headers = {}) => {
  const res = await worker.fetch(new Request('https://app-runway.example' + path, { headers }), env, ctx);
  const text = await res.text();
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, headers: res.headers };
};

const NAV = ['Prices', 'Venues', 'DIEM', 'Charts', 'API', 'About'];
const NAV_LINKS = new Set(['/', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes', '/calculator', '/cards', '/mcp', '/llms.txt']);

/** One check line. opts: html (true/false), ct (substring), active (nav label), crumb, json, anyStatus, expect */
const check = async (label, path, opts = {}) => {
  const { status, ct, text } = await get(path, opts.headers ?? {});
  const isHtml = ct.includes('text/html');
  const shell = isHtml ? (text.includes('class="site-nav') || text.includes('site-nav') || text.includes('<nav')) : null;
  const navMissing = isHtml && opts.nav ? NAV.filter((n) => !new RegExp(`>${n}<|>${n}\\b`).test(text)) : [];
  const active = opts.active ? new RegExp(`aria-current="page"[^>]*>\\s*${opts.active}\\s*<|class="[^"]*active[^"]*"[^>]*>\\s*${opts.active}\\s*<`).test(text) : null;
  const crumb = opts.crumb ? text.includes('href="/"') : null;
  const jsonOk = opts.json ? (() => { try { JSON.parse(text); return true; } catch { return false; } })() : null;
  const statusOk = opts.anyStatus ? status < 500 || opts.allow503 === true : status === (opts.expect ?? 200);
  const ctOk = opts.ct ? ct.includes(opts.ct) : (opts.html === undefined ? true : isHtml === opts.html);
  const ok = statusOk && ctOk && (opts.active ? active === true : true) && (opts.crumb ? crumb === true : true) && (opts.json ? jsonOk === true : true) && navMissing.length === 0;
  const notes = [
    isHtml ? 'html' : 'not-html',
    opts.nav ? (navMissing.length ? 'NAV MISSING: ' + navMissing.join(',') : 'nav:all') : '',
    opts.active ? `active:${active ? 'yes' : 'NO'}` : '',
    opts.crumb ? `crumb:${crumb ? 'yes' : 'NO'}` : '',
    opts.json ? `json:${jsonOk ? 'yes' : 'NO'}` : '',
    opts.note ?? '',
  ].filter(Boolean).join(' ');
  push({ label, path, status, ct: ct.split(';')[0], ok, notes });
  return { status, ct, text, headers: undefined };
};

// ---------------- v17: the six new pages, each inside the shared shell with the nav ----------------
for (const [path, active] of [['/prices', 'Prices'], ['/venues', 'Venues'], ['/diem', 'DIEM'], ['/charts', 'Charts'], ['/api-docs', 'API'], ['/about', 'About']]) {
  await check(`v17 page ${path}`, path, { html: true, nav: true, active, crumb: true });
}
await check('v17 page /calculator', '/calculator', { html: true, nav: true, active: 'Calculator', crumb: true });
await check('v17 page /stats', '/stats', { html: true, nav: true, active: 'Stats', crumb: true });
await check('v17 page /changes (browser)', '/changes', { headers: { accept: 'text/html' }, html: true, nav: true, active: 'Changes', crumb: true });
await check('v17 page /prices?q=glm', '/prices?q=glm', { html: true, nav: true, active: 'Prices' });
await check('v17 landing / (no asset bound)', '/', { html: true, nav: true, active: 'Overview' });

// ---------------- v17: GET / is the server-rendered landing page in the shared shell, NOT the old dashboard ----------------
{
  const LANDING_TITLE = '<title>Inference price board — Venice vs OpenRouter vs AntSeed vs Surplus</title>';
  const LANDING_H1 = '<h1>What AI inference costs, <em>on every venue.</em></h1>';
  const LINKS = ['/prices', '/venues', '/diem', '/changes', '/stats', '/calculator', '/charts', '/api-docs', '/about', '/api/daily-brief'];
  const OLD = ['What AI inference costs, <em>on-chain.</em>', 'id="api-list"', 'id="tbody"', 'id="cheap-list"', 'id="model-panel"', 'id="table"'];
  const r = await get('/');
  const t = r.text;
  const missingNav = ['Prices', 'Venues', 'DIEM', 'Changes', 'Stats', 'Calculator', 'Charts', 'API', 'About'].filter((n) => !new RegExp(`>\\s*${n}\\s*<`).test(t));
  const missingLinks = LINKS.filter((h) => !t.includes(`href="${h}"`));
  const oldLeft = OLD.filter((o) => t.includes(o));
  const okLanding = r.status === 200 && r.ct.includes('text/html') && t.includes(LANDING_TITLE) && t.includes(LANDING_H1)
    && t.includes('class="navbar"') && t.includes('href="/" aria-current="page"') && missingNav.length === 0 && missingLinks.length === 0
    && oldLeft.length === 0 && !/NaN|undefined/.test(t);
  push({
    label: 'v17 landing / = shell + nav, not old dashboard', path: '/', status: r.status, ct: r.ct.split(';')[0], ok: okLanding,
    notes: [
      t.includes(LANDING_TITLE) ? 'title:ok' : 'title:MISSING',
      t.includes(LANDING_H1) ? 'h1:ok' : 'h1:MISSING',
      missingNav.length ? 'NAV MISSING: ' + missingNav.join(',') : 'nav:10',
      missingLinks.length ? 'LINKS MISSING: ' + missingLinks.join(',') : 'links:all+daily-brief',
      oldLeft.length ? 'OLD DASHBOARD LEFT: ' + oldLeft.join(',') : 'old-dashboard:gone',
    ].join(' '),
  });
  // the same page for /index.html, and a bound ASSETS binding is never consulted for /
  const idx = await get('/index.html');
  let hits = 0;
  const withAssets = { DB: env.DB, ASSETS: { fetch: async () => { hits++; return new Response('<html>static board</html>', { status: 200, headers: { 'content-type': 'text/html' } }); } } };
  const viaAssets = await worker.fetch(new Request('https://app-runway.example/'), withAssets, ctx);
  const viaAssetsText = await viaAssets.text();
  const okAssets = idx.status === 200 && idx.text.includes(LANDING_H1) && viaAssets.status === 200 && hits === 0 && viaAssetsText.includes(LANDING_H1) && !viaAssetsText.includes('static board');
  push({
    label: '/index.html + ASSETS binding ignored for /', path: '/', status: `${idx.status}/${viaAssets.status}`, ct: 'text/html', ok: okAssets,
    notes: okAssets ? 'both render the landing page; ASSETS.fetch hits 0' : `index:${idx.status} assetsHits:${hits} landing:${viaAssetsText.includes(LANDING_H1)}`,
  });
}

// /changes negotiation: HTML for a browser, JSON for an explicit Accept: application/json, HTML for a plain GET
{
  const html = await get('/changes', { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' });
  const json = await get('/changes', { accept: 'application/json' });
  const plain = await get('/changes', {});
  const api = await get('/api/changes', {});
  const okAll = html.status === 200 && html.ct.includes('text/html') && json.status === 200 && json.ct.includes('application/json') && plain.status === 200 && plain.ct.includes('text/html') && api.status === 200 && api.ct.includes('application/json');
  push({ label: '/changes negotiation', path: '/changes', status: `${html.status}/${json.status}/${plain.status}/${api.status}`, ct: 'html/json/html/json', ok: okAll, notes: okAll ? 'browser->html, Accept json->json, plain->html, /api/changes->json' : 'MISMATCH' });
  const same = (() => { try { const a = JSON.parse(json.text); const b = JSON.parse(api.text); return a.against_day === b.against_day; } catch { return false; } })();
  push({ label: '/changes JSON == /api/changes', path: '/changes', status: '200', ct: 'application/json', ok: same, notes: same ? 'same against_day' : 'DIFFERENT payload' });
}

// ---------------- pre-v17 JSON API ----------------
for (const path of ['/api/health', '/api/prices', '/api/changes', '/api/usage', '/api/stats', '/api/board', '/api/diem', '/api/antseed', '/api/surplus', '/api/cheapest', '/api/movers', '/api/gaps', '/api/sellers', '/api/alerts', '/api/watchlist?slugs=gemini-4-carbon']) {
  await check('api', path, { html: false, ct: 'application/json', json: true, note: '' });
}
await check('api /api/daily-brief', '/api/daily-brief', { html: false, ct: 'application/json', json: true, anyStatus: true, allow503: true, note: '503 when only one stored day (honest, not zeros)' });
await check('api /api/model?slug=', '/api/model?slug=gemini-4-carbon', { html: false, ct: 'application/json', json: true });
await check('api /api/history?slug=', '/api/history?slug=gemini-4-carbon', { html: false, ct: 'application/json', json: true });
await check('api /api/prices.csv', '/api/prices.csv', { html: false, ct: 'text/csv' });

// ---------------- v20 / v21 JSON shape: last_changed block + the shared spot_note definition ----------------
{
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  const ch = await get('/api/changes');
  const cb = parse(ch.text);
  const okCh = ch.status === 200 && !!cb && !!cb.last_changed && typeof cb.spot_note === 'string' && cb.spot_note.startsWith('spot = ');
  push({ label: 'v20+v21 /api/changes last_changed + spot_note', path: '/api/changes', status: ch.status, ct: 'application/json', ok: okCh, notes: okCh ? 'last_changed:yes spot_note:yes' : 'MISSING last_changed or spot_note' });
  const pr = await get('/api/prices');
  const pb = parse(pr.text);
  const okPr = pr.status === 200 && !!pb && typeof pb.spot_note === 'string' && pb.spot_note.startsWith('spot = ') && pb.surplus && ('spot_read_note' in pb.surplus) && pb.surplus.spot_note === undefined;
  push({ label: 'v21 /api/prices spot_note, surplus.spot_read_note', path: '/api/prices', status: pr.status, ct: 'application/json', ok: okPr, notes: okPr ? 'spot_note:yes spot_read_note:yes (no surplus.spot_note)' : 'MISSING spot_note / spot_read_note, or surplus.spot_note still there' });
  const mv = await get('/api/movers');
  const mb = parse(mv.text);
  const okMv = mv.status === 200 && !!mb && typeof mb.spot_note === 'string' && mb.spot_note.startsWith('spot = ');
  push({ label: 'v21 /api/movers spot_note', path: '/api/movers', status: mv.status, ct: 'application/json', ok: okMv, notes: okMv ? 'spot_note:yes' : 'MISSING spot_note' });
}

// ---------------- pre-v17 MCP ----------------
await check('mcp GET json', '/mcp', { html: false, ct: 'application/json', json: true });
await check('mcp GET html', '/mcp', { headers: { accept: 'text/html' }, html: true, note: 'install page (own document, not the site shell)' });
await check('mcp server card', '/.well-known/mcp.json', { html: false, ct: 'application/json', json: true });
await check('mcp server card alias', '/.well-known/mcp/server-card.json', { html: false, ct: 'application/json', json: true });
// v43: the directory discovery pair - the AI Catalog and the PulseMCP-style MCP server card it points at
await check('v43 AI Catalog', '/.well-known/ai-catalog.json', { html: false, ct: 'application/json', json: true });
await check('v43 MCP server card (PulseMCP style)', '/.well-known/mcp-server-card.json', { html: false, ct: 'application/json', json: true });

// ---------------- pre-v17 cards, charts, badges, model pages, feeds ----------------
await check('chart', '/chart/gap.svg', { html: false, ct: 'svg' });
await check('chart', '/chart/changes.svg', { html: false, ct: 'svg' });
await check('chart', '/chart/gap.svg?days=14&theme=dark', { html: false, ct: 'svg' });
await check('chart', '/chart/changes.svg?days=7', { html: false, ct: 'svg' });
for (const n of ['overview', 'index', 'brief', 'gaps', 'diem', 'cheapest', 'antseed', 'surplus', 'sources', 'cache', 'spread']) {
  await check(`card /card/${n}.svg`, `/card/${n}.svg`, { html: false, ct: 'svg', anyStatus: n === 'spread' ? true : false });
}
await check('card /card/brief.svg', '/card/brief.svg', { html: false, ct: 'svg', anyStatus: true, allow503: true });
await check('card /card/brief.png', '/card/brief.png', { html: false, ct: 'image/png', anyStatus: true, allow503: true });
await check('card /card/overview.png', '/card/overview.png', { html: false, ct: 'image/png' });
await check('card /card/spread.png?slug=', '/card/spread.png?slug=gemini-4-carbon', { html: false, ct: 'image/png' });
await check('card /card/index.png', '/card/index.png', { html: false, ct: 'image/png' });
await check('card /card/model/<slug>.png', '/card/model/gemini-4-carbon.png', { html: false, ct: 'image/png' });
await check('card /card/model/<slug>.svg', '/card/model/gemini-4-carbon.svg', { html: false, ct: 'svg' });
await check('card /card/model/<unknown> 404', '/card/model/no-such-model-xyz.png', { expect: 404, html: false, ct: 'application/json', json: true });
await check('badge site', '/badge/site.svg', { html: false, ct: 'svg' });
await check('badge model', '/badge/gemini-4-carbon.svg', { html: false, ct: 'svg' });
await check('model page /model/<slug>', '/model/gemini-4-carbon', { html: true, crumb: true, note: 'v11 page, own stylesheet (not the v17 shell)' });
await check('model page /m/<slug>', '/m/gemini-4-carbon', { html: true, crumb: true, note: 'v11 page, own stylesheet' });
await check('model page unknown', '/model/no-such-model-xyz', { expect: 404, html: true });
await check('llms.txt', '/llms.txt', { html: false, ct: 'text/plain' });
await check('sitemap.xml', '/sitemap.xml', { html: false, ct: 'xml' });
await check('feed.xml (Atom)', '/feed.xml', { html: false, ct: 'xml' });
await check('cards gallery /cards', '/cards', { html: true });
await check('404', '/no-such-route-xyz', { expect: 404, html: false, ct: 'application/json', json: true });

// llms.txt and sitemap must name the six new pages
{
  const llms = await get('/llms.txt');
  const missingL = ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about'].filter((x) => !llms.text.includes(x));
  push({ label: 'llms.txt names v17 pages', path: '/llms.txt', status: llms.status, ct: 'text/plain', ok: missingL.length === 0, notes: missingL.length ? 'missing ' + missingL.join(',') : 'all six present' });
  const sm = await get('/sitemap.xml');
  const missingS = ['/prices', '/venues', '/diem', '/charts', '/api-docs', '/about'].filter((x) => !sm.text.includes(x));
  push({ label: 'sitemap names v17 pages', path: '/sitemap.xml', status: sm.status, ct: 'xml', ok: missingS.length === 0, notes: missingS.length ? 'missing ' + missingS.join(',') : 'all six present' });
  // every nav link the pages print must answer 200
  const pages = ['/', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes', '/calculator'];
  const seen = new Set();
  for (const p of pages) {
    const { text } = await get(p, { accept: 'text/html' });
    for (const m of text.matchAll(/href="(\/[a-z0-9\-/]*?)"/g)) if (NAV_LINKS.has(m[1])) seen.add(m[1]);
  }
  const bad = [];
  for (const href of seen) {
    const r = await get(href);
    if (r.status !== 200) bad.push(`${href}:${r.status}`);
  }
  push({ label: 'every internal nav link answers 200', path: `${seen.size} links`, status: bad.length ? 'bad' : '200', ct: 'html', ok: bad.length === 0, notes: bad.length ? bad.join(' ') : [...seen].join(' ') });
}

// ---------------- content: the v17 pages are real pages, not empty shells ----------------
{
  const rows = (t) => (t.match(/<tr data-search/g) || []).length;
  const all = await get("/prices", { accept: "text/html" });
  const q = await get("/prices?q=glm", { accept: "text/html" });
  const nAll = rows(all.text), nQ = rows(q.text);
  push({ label: "/prices table rows, ?q= filters without JS", path: "/prices?q=glm", status: all.status, ct: "html", ok: nAll > 0 && nQ > 0 && nQ < nAll, notes: `${nAll} rows -> ${nQ} rows for q=glm` });
  for (const [path, min] of [["/venues", 3], ["/diem", 1], ["/charts", 1], ["/api-docs", 2], ["/about", 2]]) {
    const r = await get(path, { accept: "text/html" });
    const h1 = (r.text.match(/<h1[^>]*>([^<]*)/) || [])[1] ?? "";
    const h2 = (r.text.match(/<h2/g) || []).length;
    const ok = r.status === 200 && h1.trim().length > 3 && h2 >= min && r.text.length > 4000;
    push({ label: `content ${path}`, path, status: r.status, ct: "html", ok, notes: `${r.text.length}b h1:"${h1.trim().slice(0, 40)}" h2s:${h2}` });
  }
  const dated = await get("/changes?date=2026-12-29", { accept: "text/html" });
  push({ label: "/changes?date= (day selector)", path: "/changes?date=2026-12-29", status: dated.status, ct: "html", ok: dated.status === 200 && dated.text.includes("2026-12-29"), notes: "renders the stored day" });
  const robots = await get("/robots.txt");
  push({ label: "/robots.txt", path: "/robots.txt", status: robots.status, ct: (robots.ct || "-").split(";")[0], ok: robots.status === 200 || robots.status === 404, notes: robots.status === 200 ? "served" : "not a route (assets binding serves it in Cloudflare)" });
}

// ---------------- MCP POST: initialize, tools/list, and one call per tool ----------------
{
  const post = async (body) => {
    const res = await worker.fetch(new Request('https://app-runway.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
    }), env, ctx);
    return { status: res.status, text: await res.text() };
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify-routes', version: '1' } } });
  let initOk = false; try { initOk = JSON.parse(init.text)?.result?.serverInfo != null; } catch { /* noop */ }
  push({ label: 'MCP POST initialize', path: '/mcp', status: init.status, ct: 'json', ok: init.status === 200 && initOk, notes: initOk ? 'serverInfo present' : 'NO serverInfo' });
  const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  let tools = []; try { tools = JSON.parse(list.text)?.result?.tools ?? []; } catch { /* noop */ }
  push({ label: 'MCP POST tools/list', path: '/mcp', status: list.status, ct: 'json', ok: list.status === 200 && tools.length === 12, notes: `${tools.length} tools: ${tools.map((t) => t.name).join(', ')}` });
  const argsFor = { inference_prices: { model: 'gemini-4-carbon' }, price_changes: {}, diem_stats: {}, list_models: {}, price_gap: {} };
  let id = 3;
  for (const t of tools) {
    const a = argsFor[t.name] ?? {};
    const r = await post({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name: t.name, arguments: a } });
    let parsed = null; try { parsed = JSON.parse(r.text); } catch { /* noop */ }
    const ok = r.status === 200 && parsed?.jsonrpc === '2.0' && parsed?.result != null;
    push({ label: `MCP tool ${t.name}`, path: '/mcp', status: r.status, ct: 'json', ok: !!ok, notes: parsed?.error ? `error:${JSON.stringify(parsed.error).slice(0, 70)}` : 'result present' });
  }
  // an unknown tool is an MCP error, not a crash
  const bad = await post({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  let bp = null; try { bp = JSON.parse(bad.text); } catch { /* noop */ }
  const badFlag = bp?.error != null || bp?.result?.isError === true;
  push({ label: 'MCP unknown tool -> isError', path: '/mcp', status: bad.status, ct: 'json', ok: badFlag, notes: bp?.error ? 'jsonrpc error' : bp?.result?.isError === true ? 'result.isError:true (MCP tool error)' : 'NO error flagged' });
  // and a malformed body is refused cleanly
  const res = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' }), env, ctx);
  const bt = await res.text();
  push({ label: 'MCP malformed body', path: '/mcp', status: res.status, ct: 'json', ok: res.status >= 400 && res.status < 500, notes: bt.slice(0, 60) });

  // v19: the session — initialize answers with Mcp-Session-Id, and a tools/call on it is attributed
  {
    const postS = async (body, sid) => {
      const res = await worker.fetch(new Request('https://app-runway.example/mcp', {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...(sid ? { 'mcp-session-id': sid } : {}) }, body: JSON.stringify(body),
      }), env, ctx);
      return { res, status: res.status, text: await res.text(), sid: res.headers.get('mcp-session-id') };
    };
    const i2 = await postS({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Verify Session', version: '1' } } });
    const sid = i2.sid;
    const sidOk = !!sid && /^s[0-9a-f]{32}$/.test(sid);
    const c2 = await postS({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'diem', arguments: {} } }, sid);
    const echoed = c2.sid === sid;
    await new Promise((r) => setTimeout(r, 30));
    const usage = await get('/api/usage?fresh=1');
    let byClient = null;
    try { byClient = JSON.parse(usage.text)?.mcp_tool_calls?.by_client ?? null; } catch { /* noop */ }
    const attributed = !!byClient && !!byClient['verify-session'] && byClient['verify-session'].diem >= 1;
    push({
      label: 'v19 MCP session attribution', path: '/mcp', status: `${i2.status}/${c2.status}`, ct: 'json',
      ok: sidOk && echoed && attributed,
      notes: [
        sidOk ? `id:${sid.slice(0, 9)}…` : 'NO session id on initialize',
        echoed ? 'echoed on tools/call' : 'NOT echoed',
        attributed ? 'by_client.verify-session.diem>=1' : `by_client=${JSON.stringify(byClient)}`,
      ].join(' '),
    });
    const usageOk = (() => { try { const u = JSON.parse(usage.text); return typeof u.mcp_tool_calls?.unattributed === 'number' && u.mcp_tool_calls?.by_client && typeof u.mcp_tool_calls.by_client === 'object'; } catch { return false; } })();
    push({ label: 'v19 /api/usage keeps its fields + by_client', path: '/api/usage', status: usage.status, ct: 'application/json', ok: usageOk, notes: usageOk ? 'total, tools, by_client, unattributed' : 'MISSING by_client' });

    // v22: conversation vs list — a session that lists the cheapest models and then asks the price
    // of a slug the list returned is DEPENDENT; one that only probes is INDEPENDENT
    const conv = await postS({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 3 } } }, sid);
    let listedSlug = null;
    try {
      const payload = JSON.parse(JSON.parse(conv.text).result.content[0].text);
      listedSlug = payload?.models?.[0]?.slug ?? null;
    } catch { /* no slug read */ }
    if (listedSlug) await postS({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: listedSlug } } }, sid);
    const i3 = await postS({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Verify Probe', version: '1' } } });
    await postS({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'z-ai-glm-5.3' } } }, i3.sid);
    await new Promise((r) => setTimeout(r, 30));
    const usage2 = await get('/api/usage?fresh=1');
    let sess = null;
    let calls = null;
    let defs = null;
    let line = null;
    try {
      const m = JSON.parse(usage2.text)?.mcp_tool_calls ?? {};
      sess = m.sessions ?? null;
      calls = m.calls ?? null;
      defs = m.definitions ?? null;
      line = m.sessions_line ?? null;
    } catch { /* noop */ }
    const v22Ok = !!listedSlug && !!sess && !!calls && !!defs
      && sess.dependent >= 1 && sess.independent >= 1
      && typeof sess.unknown === 'number' && typeof sess.total === 'number' && typeof sess.unattributed_calls === 'number'
      && typeof calls.dependent === 'number' && typeof calls.independent === 'number' && typeof calls.unknown === 'number'
      && calls.dependent + calls.independent + calls.unknown === calls.total
      && typeof defs.dependent === 'string' && typeof defs.independent === 'string' && typeof line === 'string';
    push({
      label: 'v22 conversation vs list in /api/usage', path: '/api/usage', status: usage2.status, ct: 'application/json', ok: v22Ok,
      notes: v22Ok
        ? `sessions d/i/u=${sess.dependent}/${sess.independent}/${sess.unknown} · calls d/i/u=${calls.dependent}/${calls.independent}/${calls.unknown} · ${line}`
        : `sessions=${JSON.stringify(sess)} calls=${JSON.stringify(calls)} slug=${listedSlug} line=${line}`,
    });
  }
}

// ---------------- v23: DeepInfra as the fifth venue (fixture: 3 rows parse of 7 raw) ----------------
{
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  const pr = await get('/api/prices');
  const pb = parse(pr.text);
  const carbon = (pb?.rows ?? []).find((r) => r.slug === 'gemini-4-carbon');
  // v23 fix: rate_per_input_token_cached is a rate MULTIPLIER on the input price (0.2 on a $4 input
  // = $0.8 per 1M cached), never cents per token (the old code published "cache": 2000 here, 5000 live)
  const okPr = pr.status === 200 && pb?.counts?.deepinfra_priced === 3 && pb?.counts?.matched_deepinfra === 1
    && !!pb?.source?.deepinfra && pb.source.deepinfra.url === 'https://api.deepinfra.com/models/list'
    && !!carbon?.deepinfra && carbon.deepinfra.input === 4 && carbon.deepinfra.output === 20 && carbon.deepinfra.blend === 8
    && carbon.deepinfra.cache === 0.8 && carbon.deepinfra.cache <= carbon.deepinfra.input
    && String(carbon?.cheapest?.note ?? '').includes('DeepInfra')
    && pb?.deepinfra?.ok === true && pb?.deepinfra?.models_priced === 3;
  push({ label: 'v23 /api/prices DeepInfra block, counts, source', path: '/api/prices', status: pr.status, ct: 'application/json', ok: okPr, notes: okPr ? 'deepinfra_priced 3 · matched 1 · gemini 4/20 blend 8 · cache 0.8 · source listed' : `counts=${JSON.stringify(pb?.counts)} carbon.deepinfra=${JSON.stringify(carbon?.deepinfra)} deepinfra=${JSON.stringify(pb?.deepinfra)}` });
  // v23 fix: no DeepInfra cached price anywhere on the board may be above its own input price (or absurd)
  const badCache = (pb?.rows ?? []).filter((r) => r?.deepinfra && r.deepinfra.cache !== null && r.deepinfra.cache !== undefined && !(r.deepinfra.cache > 0 && r.deepinfra.cache <= r.deepinfra.input));
  push({ label: 'v23 DeepInfra cached price is a share of input, never above it', path: '/api/prices', status: pr.status, ct: 'application/json', ok: badCache.length === 0, notes: badCache.length ? `rows with a bad cache: ${badCache.map((r) => `${r.slug} ${JSON.stringify(r.deepinfra)}`).join(', ')}` : 'every deepinfra.cache is 0 < cache <= input (gemini 0.8 of 4)' });
  const vn = await get('/venues', { accept: 'text/html' });
  const okV = vn.status === 200 && vn.text.includes('id="deepinfra"') && vn.text.includes('Cheapest on DeepInfra') && vn.text.includes('api.deepinfra.com/models/list') && vn.text.includes('cents_per_input_token') && !/NaN|undefined/.test(vn.text);
  push({ label: 'v23 /venues has a DeepInfra section', path: '/venues', status: vn.status, ct: 'text/html', ok: okV, notes: okV ? 'section + cheapest table + units note' : 'MISSING DeepInfra section or NaN/undefined on the page' });
  const pp = await get('/prices', { accept: 'text/html' });
  // the fixture has no row priced on all five venues, so any row whose data-src names deepinfra counts
  const diSrcRows = [...pp.text.matchAll(/data-src="([^"]*)"/g)].map((m) => m[1]).filter((s) => /\bdeepinfra\b/.test(s));
  const okP = pp.status === 200 && pp.text.includes('DeepInfra in') && pp.text.includes('DeepInfra out') && pp.text.includes('cheaper-deepinfra') && diSrcRows.length >= 1 && !/NaN|undefined/.test(pp.text);
  push({ label: 'v23 /prices has the DeepInfra columns + filter', path: '/prices', status: pp.status, ct: 'text/html', ok: okP, notes: okP ? `DeepInfra in/out columns, filter option, ${diSrcRows.length} row(s) data-src names deepinfra` : `MISSING DeepInfra column or filter (data-src rows with deepinfra: ${diSrcRows.length})` });
  const hl = await get('/api/health');
  const hb = parse(hl.text);
  const okH = hl.status === 200 && hb?.deepinfra === 'ok' && hb?.deepinfra_models_priced === 3 && !!hb?.sources?.deepinfra && hb?.read_at_by_source?.deepinfra !== undefined;
  push({ label: 'v23 /api/health names deepinfra', path: '/api/health', status: hl.status, ct: 'application/json', ok: okH, notes: okH ? 'deepinfra ok · 3 priced · read_at present' : `deepinfra=${hb?.deepinfra} priced=${hb?.deepinfra_models_priced} sources=${!!hb?.sources?.deepinfra}` });
  const di = await get('/api/deepinfra');
  const db = parse(di.text);
  const okD = di.status === 200 && db?.ok === true && db?.deepinfra?.models_priced === 3 && db?.deepinfra?.models_matched === 1 && !!db?.source?.url;
  push({ label: 'v23 /api/deepinfra', path: '/api/deepinfra', status: di.status, ct: 'application/json', ok: okD, notes: okD ? 'ok · 3 priced · 1 matched' : `ok=${db?.ok} priced=${db?.deepinfra?.models_priced} matched=${db?.deepinfra?.models_matched}` });
  // MCP get_model_price carries the deepinfra block, and the tools/list descriptions mention DeepInfra
  const postMcp = async (body) => {
    const res = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env, ctx);
    return { status: res.status, text: await res.text() };
  };
  const gm = await postMcp({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } });
  let gp = null;
  try { gp = JSON.parse(JSON.parse(gm.text).result.content[0].text); } catch { gp = null; }
  const okG = gm.status === 200 && gp?.model?.deepinfra?.input === 4 && gp?.model?.deepinfra?.output === 20
    && gp?.model?.deepinfra?.cache === 0.8 && !!gp?.sources?.deepinfra && typeof gp?.answer === 'string';
  push({ label: 'v23 MCP get_model_price includes deepinfra', path: '/mcp', status: gm.status, ct: 'json', ok: okG, notes: okG ? `deepinfra ${gp.model.deepinfra.input}/${gp.model.deepinfra.output} · cache ${gp.model.deepinfra.cache} · answer: ${String(gp.answer).slice(0, 80)}` : `deepinfra=${JSON.stringify(gp?.model?.deepinfra)} answer=${String(gp?.answer ?? '').slice(0, 60)}` });
  const cm = await postMcp({ jsonrpc: '2.0', id: 43, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 10 } } });
  let cp = null;
  try { cp = JSON.parse(JSON.parse(cm.text).result.content[0].text); } catch { cp = null; }
  const cheapGem = (cp?.models ?? []).find((m) => m.slug === 'gemini-4-carbon');
  const okCheap = cm.status === 200 && cheapGem && cheapGem.deepinfra && cheapGem.deepinfra.input === 4 && cheapGem.deepinfra.output === 20;
  push({ label: 'v23 MCP cheapest_models includes deepinfra', path: '/mcp', status: cm.status, ct: 'json', ok: okCheap, notes: okCheap ? `gemini-4-carbon deepinfra ${cheapGem.deepinfra.input}/${cheapGem.deepinfra.output} (source ${cheapGem.source})` : `gemini deepinfra=${JSON.stringify(cheapGem?.deepinfra)} models=${(cp?.models ?? []).map((m) => m.slug).join(',')}` });
  const tl = await postMcp({ jsonrpc: '2.0', id: 42, method: 'tools/list', params: {} });
  let tools = [];
  try { tools = JSON.parse(tl.text)?.result?.tools ?? []; } catch { tools = []; }
  const toolsTxt = JSON.stringify(tools);
  const nTools = (toolsTxt.match(/DeepInfra/g) ?? []).length;
  // the two price tools name DeepInfra, and price_changes lists deepinfra among the sources it diffs
  const namedTools = tools.filter((t) => /deepinfra/i.test(String(t.description ?? ''))).map((t) => t.name);
  const okTl = tl.status === 200 && nTools >= 2 && ['get_model_price', 'cheapest_models'].every((n) => namedTools.includes(n)) && namedTools.includes('price_changes');
  push({ label: 'v23 MCP tools/list descriptions mention DeepInfra', path: '/mcp', status: tl.status, ct: 'json', ok: okTl, notes: `${nTools} DeepInfra mentions across ${namedTools.length} tools: ${namedTools.join(', ')}` });
  // the CSV, llms.txt, /about and /api-docs name the fifth venue
  const csv = await get('/api/prices.csv');
  const csvHead = csv.text.split('\n')[0];
  const okC = csv.status === 200 && csvHead.includes('deepinfra_in') && csvHead.includes('deepinfra_out') && csvHead.includes('deepinfra_cache');
  push({ label: 'v23 /api/prices.csv DeepInfra columns', path: '/api/prices.csv', status: csv.status, ct: 'text/csv', ok: okC, notes: okC ? 'deepinfra_in/out/cache columns present' : 'MISSING DeepInfra CSV columns' });
  const llms = await get('/llms.txt');
  const okL = llms.status === 200 && llms.text.includes('api.deepinfra.com/models/list') && llms.text.includes('cents x 10000') && llms.text.includes('DeepInfra');
  push({ label: 'v23 llms.txt documents DeepInfra', path: '/llms.txt', status: llms.status, ct: 'text/plain', ok: okL, notes: okL ? 'source, units and name present' : 'MISSING DeepInfra in llms.txt' });
  const ab = await get('/about', { accept: 'text/html' });
  const okA = ab.status === 200 && ab.text.includes('api.deepinfra.com/models/list') && ab.text.includes('cents_per_input_token');
  push({ label: 'v23 /about lists the DeepInfra source', path: '/about', status: ab.status, ct: 'text/html', ok: okA, notes: okA ? 'source row + fields' : 'MISSING DeepInfra source row' });
  const ad = await get('/api-docs', { accept: 'text/html' });
  const okAd = ad.status === 200 && ad.text.includes('/api/deepinfra') && ad.text.includes('DeepInfra');
  push({ label: 'v23 /api-docs names DeepInfra and /api/deepinfra', path: '/api-docs', status: ad.status, ct: 'text/html', ok: okAd, notes: okAd ? 'endpoint row + venue named' : 'MISSING DeepInfra in /api-docs' });
  const st = await get('/api/stats');
  const sb = parse(st.text);
  const okS = st.status === 200 && sb?.counts?.deepinfra_priced === 3 && sb?.pricing?.source_wins && typeof sb.pricing.source_wins.deepinfra === 'number' && sb?.index?.today?.source_wins && typeof sb.index.today.source_wins.deepinfra === 'number' && sb?.index?.today?.total_models && typeof sb.index.today.total_models.deepinfra === 'number';
  push({ label: 'v23 /api/stats source_wins + total_models carry deepinfra', path: '/api/stats', status: st.status, ct: 'application/json', ok: okS, notes: okS ? `wins.deepinfra ${sb.pricing.source_wins.deepinfra} · total_models.deepinfra ${sb.index.today.total_models.deepinfra}` : `wins=${JSON.stringify(sb?.pricing?.source_wins)} total=${JSON.stringify(sb?.index?.today?.total_models)}` });
  // the daily brief definitions mention deepinfra among the sources (a 503 here means no two stored days yet)
  const bf = await get('/api/daily-brief');
  const bb = parse(bf.text);
  const defs = bb?.definitions?.source ?? '';
  push({ label: 'v23 brief definitions name deepinfra', path: '/api/daily-brief', status: bf.status, ct: 'application/json', ok: bf.status === 200 ? defs.includes('deepinfra') : (bf.status === 503 && bb?.unavailable === true), notes: bf.status === 200 ? `source definition: ${String(defs).slice(0, 90)}` : 'no two stored snapshots yet: unavailable, never zeros' });
}

// ---------------- v23: DeepInfra through the stored snapshot, the day diff and the daily brief ----------------
{
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  stubFetch();
  const w = (await import('../worker/index.js?verify=v23-deepinfra-snap')).default;
  const env3 = { DB: fakeD1() };
  const g3 = async (path, headers = {}) => {
    const res = await w.fetch(new Request('https://app-runway.example' + path, { headers }), env3, ctx);
    return { status: res.status, ct: res.headers.get('content-type') ?? '', text: await res.text() };
  };
  // yesterday's snapshot, from today's live rows, with gemini-4-carbon's DeepInfra input at $2 (today it reads $4)
  const bd = parse((await g3('/api/board')).text);
  const pair = (e) => (e ? [e.input, e.output] : null);
  const yday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const day1Rows = (bd?.rows ?? []).map((r) => ({
    k: r.key, s: r.slug,
    v: pair(r.venice), o: pair(r.openrouter),
    a: r.antseed && r.antseed.paid !== false ? pair(r.antseed) : null,
    d: r.slug === 'gemini-4-carbon' ? [2, 20] : pair(r.deepinfra),
    x: r.surplus && r.surplus.spot ? pair(r.surplus.spot) : null,
    f: r.free === true ? 1 : 0,
  }));
  const day1 = JSON.stringify({ day: yday, fetched_at: `${yday}T00:05:00.000Z`, rows: day1Rows, diem: null, antseed: null, surplus: bd?.surplus ? { markets: bd.surplus.markets ?? null, reference_models: bd.surplus.reference_models ?? null, spot_ok: bd.surplus.spot_ok === true, markets_read_at: bd.surplus.markets_read_at ?? null, spot_matched: bd.surplus.spot_matched ?? null } : null, counts: bd?.counts ?? null });
  await env3.DB.prepare('INSERT OR IGNORE INTO snapshots (day, json, created_at) VALUES (?, ?, ?)').bind(yday, day1, `${yday}T00:05:00.000Z`).run();
  // the snapshot stores the DeepInfra price as `d` (absent, never 0, on a row DeepInfra does not price)
  const stored = JSON.parse(env3.DB.rows.get(yday).json);
  const storedGem = (stored.rows ?? []).find((r) => r.s === 'gemini-4-carbon');
  const storedAstra = (stored.rows ?? []).find((r) => r.s === 'openai-gpt-6-astra');
  const okSnap = storedGem && Array.isArray(storedGem.d) && storedGem.d[0] === 2 && storedGem.d[1] === 20 && storedAstra && storedAstra.d === null;
  push({ label: 'v23 snapshot stores DeepInfra prices as d', path: '/api/board', status: 200, ct: 'application/json', ok: okSnap, notes: okSnap ? 'gemini d [2,20] · a row DeepInfra does not price has d null, never 0' : `gemini d=${JSON.stringify(storedGem?.d)} astra d=${JSON.stringify(storedAstra?.d)}` });
  // the day diff against the stored day carries the DeepInfra move (2 -> 4 on gemini-4-carbon input)
  const ch = await g3('/api/changes');
  const cj = parse(ch.text);
  const dRow = (cj?.changes?.prices ?? []).find((c) => c.slug === 'gemini-4-carbon' && c.source === 'deepinfra' && c.field === 'input');
  const okCh = ch.status === 200 && !!dRow && dRow.from === 2 && dRow.to === 4 && dRow.dir === 'up';
  push({ label: 'v23 /api/changes carries a DeepInfra move', path: '/api/changes', status: ch.status, ct: 'application/json', ok: okCh, notes: okCh ? `gemini-4-carbon deepinfra input ${dRow.from} -> ${dRow.to} (${dRow.dir})` : `no deepinfra move in prices: ${JSON.stringify((cj?.changes?.prices ?? []).map((p) => `${p.slug}:${p.source}:${p.field}`))}` });
  // the /changes page names DeepInfra as a compared source
  const page = await g3('/changes', { accept: 'text/html' });
  const okPage = page.status === 200 && page.text.includes('DeepInfra') && page.text.includes('gemini-4-carbon') && !/NaN|undefined/.test(page.text);
  push({ label: 'v23 /changes page names DeepInfra as compared', path: '/changes', status: page.status, ct: 'text/html', ok: okPage, notes: okPage ? 'DeepInfra row + the changed model, no NaN/undefined' : 'MISSING DeepInfra or NaN on /changes' });
  // the daily brief (two stored days: the seeded day and today's stored snapshot) carries DeepInfra
  await g3('/api/prices.csv'); // stores today's snapshot
  const bf2 = await g3('/api/daily-brief?fresh=1');
  const bb2 = parse(bf2.text);
  const diVenue = bb2?.by_venue?.deepinfra;
  const okBrief = bf2.status === 200 && String(bb2?.definitions?.source ?? '').includes('deepinfra')
    && Array.isArray(bb2?.compared_sources) && bb2.compared_sources.includes('deepinfra')
    && typeof diVenue === 'number'
    && (bb2?.top_movers ?? []).some((m) => m.source === 'deepinfra');
  push({ label: 'v23 daily brief carries DeepInfra', path: '/api/daily-brief', status: bf2.status, ct: 'application/json', ok: okBrief, notes: okBrief ? `by_venue.deepinfra ${diVenue} · compared_sources includes deepinfra · a DeepInfra top mover · definitions name it` : `status=${bf2.status} defs=${String(bb2?.definitions?.source ?? '').slice(0, 40)} by_venue=${JSON.stringify(bb2?.by_venue)} compared=${JSON.stringify(bb2?.compared_sources)} movers=${JSON.stringify((bb2?.top_movers ?? []).map((m) => `${m.slug}:${m.source}`))}` });
}

// ---------------- v23: a failed DeepInfra read is unavailable everywhere, never 0 ----------------
{
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  stubFetch({ deepinfraFail: true });
  const w = (await import('../worker/index.js?verify=v23-deepinfra-fail')).default;
  const env4 = { DB: fakeD1() };
  const g4 = async (path, headers = {}) => {
    const res = await w.fetch(new Request('https://app-runway.example' + path, { headers }), env4, ctx);
    return { status: res.status, ct: res.headers.get('content-type') ?? '', text: await res.text() };
  };
  const pj = parse((await g4('/api/prices')).text);
  const gem = (pj?.rows ?? []).find((r) => r.slug === 'gemini-4-carbon');
  const okP = pj?.deepinfra?.ok === false && !!pj?.errors?.deepinfra
    && pj?.counts?.deepinfra_priced === null && pj?.counts?.matched_deepinfra === null
    && pj?.deepinfra?.models_priced === null && pj?.deepinfra?.models_matched === null
    && gem && gem.deepinfra === null && !!gem.cheapest
    && pj?.counts?.matched_openrouter > 0 && pj?.counts?.matched_antseed > 0 && pj?.counts?.matched_surplus > 0;
  push({ label: 'v23 failed DeepInfra: counts null, never 0', path: '/api/prices', status: 200, ct: 'application/json', ok: okP, notes: okP ? 'deepinfra ok:false, error set, every count null, row deepinfra null, other four sources still serve' : `counts=${JSON.stringify(pj?.counts)} deepinfra=${JSON.stringify(pj?.deepinfra)} errors=${JSON.stringify(pj?.errors)}` });
  const hj = parse((await g4('/api/health')).text);
  const okH = hj?.deepinfra === 'unavailable' && hj?.deepinfra_models_priced === null && hj?.read_at_by_source?.deepinfra === null;
  push({ label: 'v23 failed DeepInfra: /api/health unavailable', path: '/api/health', status: 200, ct: 'application/json', ok: okH, notes: okH ? 'deepinfra unavailable · models priced null · read_at null' : `deepinfra=${hj?.deepinfra} priced=${hj?.deepinfra_models_priced} read_at=${hj?.read_at_by_source?.deepinfra}` });
  const dj = parse((await g4('/api/deepinfra')).text);
  const okD = dj?.ok === false && !!dj?.deepinfra?.error;
  push({ label: 'v23 failed DeepInfra: /api/deepinfra error', path: '/api/deepinfra', status: 200, ct: 'application/json', ok: okD, notes: okD ? `ok:false with error: ${String(dj.deepinfra.error).slice(0, 40)}` : `ok=${dj?.ok} error=${dj?.deepinfra?.error}` });
  const vf = await g4('/venues', { accept: 'text/html' });
  const okV = vf.status === 200 && vf.text.includes('empty, not zero') && vf.text.includes('unavailable') && !/NaN|undefined/.test(vf.text);
  push({ label: 'v23 failed DeepInfra: /venues says unavailable', path: '/venues', status: vf.status, ct: 'text/html', ok: okV, notes: okV ? 'unavailable + "empty, not zero", no NaN/undefined' : 'MISSING unavailable wording on /venues' });
  const sf = parse((await g4('/api/stats')).text);
  const okS = sf?.counts?.deepinfra_priced === null
    && sf?.pricing?.source_wins?.deepinfra === null
    && sf?.index?.today?.total_models?.deepinfra === null
    && typeof sf?.pricing?.source_wins?.total === 'number' && sf.pricing.source_wins.total > 0;
  push({ label: 'v23 failed DeepInfra: /api/stats null, never 0', path: '/api/stats', status: 200, ct: 'application/json', ok: okS, notes: okS ? `wins.deepinfra null · total_models.deepinfra null · total wins ${sf.pricing.source_wins.total}` : `counts.deepinfra_priced=${sf?.counts?.deepinfra_priced} wins.deepinfra=${JSON.stringify(sf?.pricing?.source_wins?.deepinfra)} total_models.deepinfra=${sf?.index?.today?.total_models?.deepinfra}` });
  const spg = await g4('/stats', { accept: 'text/html' });
  const okSp = spg.status === 200 && !spg.text.includes('DeepInfra 0') && !/NaN|undefined/.test(spg.text);
  push({ label: 'v23 failed DeepInfra: /stats prints no DeepInfra 0', path: '/stats', status: spg.status, ct: 'text/html', ok: okSp, notes: okSp ? 'no "DeepInfra 0" tile or text, no NaN/undefined' : 'FOUND "DeepInfra 0" or NaN/undefined on /stats' });
  const prg = await g4('/prices', { accept: 'text/html' });
  const okPrg = prg.status === 200 && prg.text.includes('deepinfra') && prg.text.includes('empty, not zero') && !/NaN|undefined/.test(prg.text);
  push({ label: 'v23 failed DeepInfra: /prices banner names it', path: '/prices', status: prg.status, ct: 'text/html', ok: okPrg, notes: okPrg ? 'error banner names deepinfra, "empty, not zero"' : 'MISSING deepinfra error banner on /prices' });
  stubFetch();
}

// ---------------- v24: the DeepInfra cached-input fix (rate is a multiplier; null/0/absurd -> null) ----------------
{
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  // a DeepInfra list with: a 0.2 rate on $4 input (-> $0.80 cached), a raw 300 value (absurd -> null),
  // a 0 rate (-> null), and the live case deepseek-v3-2 $0.26 input rate 0.2 (-> $0.052 cached)
  const DI24 = [
    { model_name: 'google/gemini-4-carbon', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.0004, cents_per_output_token: 0.002, rate_per_input_token_cached: 0.2 }, max_tokens: 1000000, private: 0 },
    { model_name: 'z-ai/glm-5.3', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000175, cents_per_output_token: 0.00055, rate_per_input_token_cached: 300 }, max_tokens: 128000, private: 0 },
    { model_name: 'openai/gpt-6-astra', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.001, cents_per_output_token: 0.005, rate_per_input_token_cached: 0 }, max_tokens: 128000, private: 0 },
    { model_name: 'deepseek-ai/DeepSeek-V3.2', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.000038, rate_per_input_token_cached: 0.2 }, max_tokens: 160000, private: 0 },
  ];
  const V24 = { data: [...VENICE.data, { id: 'deepseek-v3-2', type: 'text', model_spec: { name: 'DeepSeek V3.2', pricing: { input: { usd: 0.26 }, output: { usd: 0.38 }, cache_input: { usd: 0.13 } } } }] };
  stubFetch({ venice: V24, deepinfra: DI24 });
  const w = (await import('../worker/index.js?verify=v24-deepinfra-cache')).default;
  const env5 = { DB: fakeD1() };
  const g5 = async (path, headers = {}) => {
    const res = await w.fetch(new Request('https://app-runway.example' + path, { headers }), env5, ctx);
    return { status: res.status, ct: res.headers.get('content-type') ?? '', text: await res.text() };
  };
  const pr = await g5('/api/prices');
  const pj = parse(pr.text);
  const row = (slug) => (pj?.rows ?? []).find((r) => r.slug === slug);
  const ds = row('deepseek-v3-2');
  const gem = row('gemini-4-carbon');
  const glm = row('z-ai-glm-5-3');
  const astra = row('openai-gpt-6-astra');
  const okP = pr.status === 200
    && ds?.deepinfra?.input === 0.26 && ds?.deepinfra?.cache === 0.052
    && gem?.deepinfra?.cache === 0.8
    && glm?.deepinfra?.cache === null && glm?.deepinfra?.input === 1.75
    && astra?.deepinfra?.cache === null
    && /RATE MULTIPLIER/.test(String(pj?.source?.deepinfra?.note ?? ''))
    && /above 1/.test(String(pj?.source?.deepinfra?.note ?? ''))
    && (pj?.rows ?? []).every((r) => !r?.deepinfra || r.deepinfra.cache === null || (r.deepinfra.cache > 0 && r.deepinfra.cache <= r.deepinfra.input));
  push({ label: 'v24 DeepInfra cache = input x rate (null if absurd)', path: '/api/prices', status: pr.status, ct: 'application/json', ok: okP, notes: okP ? 'deepseek-v3-2 0.052 · gemini 0.8 · glm (rate 300) null · astra (rate 0) null · note says multiplier' : `ds=${JSON.stringify(ds?.deepinfra)} gem=${JSON.stringify(gem?.deepinfra)} glm=${JSON.stringify(glm?.deepinfra)} astra=${JSON.stringify(astra?.deepinfra)}` });
  const md = await g5('/api/model?slug=deepseek-v3-2');
  const mj = parse(md.text);
  const okM = md.status === 200 && mj?.model?.deepinfra?.cache === 0.052 && !/5000/.test(md.text);
  push({ label: 'v24 /api/model cache 0.052, never 5000', path: '/api/model', status: md.status, ct: 'application/json', ok: okM, notes: okM ? 'model.deepinfra.cache 0.052' : `model.deepinfra=${JSON.stringify(mj?.model?.deepinfra)}` });
  const pg = await g5('/model/deepseek-v3-2', { accept: 'text/html' });
  const okPg = pg.status === 200 && pg.text.includes('cached input $0.052') && !pg.text.includes('cached input $5000') && !/NaN|undefined/.test(pg.text);
  push({ label: 'v24 /model page prints cached input $0.052', path: '/model/deepseek-v3-2', status: pg.status, ct: 'text/html', ok: okPg, notes: okPg ? 'cached input $0.052 on the DeepInfra row' : 'MISSING cached input $0.052 on /model/deepseek-v3-2' });
  const pg2 = await g5('/model/z-ai-glm-5-3', { accept: 'text/html' });
  const okPg2 = pg2.status === 200 && !pg2.text.includes('cached input') && !/NaN|undefined/.test(pg2.text);
  push({ label: 'v24 /model prints no cache for an absurd rate', path: '/model/z-ai-glm-5-3', status: pg2.status, ct: 'text/html', ok: okPg2, notes: okPg2 ? 'no cached input note (null, never a 0 or a raw rate)' : 'FOUND a cached input note on a null cache' });
  // MCP get_model_price
  const mcpRes = await w.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'deepseek-v3-2' } } }) }), env5, ctx);
  const mcpText = await mcpRes.text();
  let gp = null;
  try { gp = JSON.parse(JSON.parse(mcpText).result.content[0].text); } catch { /* ignore */ }
  const okMcp = mcpRes.status === 200 && gp?.model?.deepinfra?.cache === 0.052 && !/5000/.test(mcpText);
  push({ label: 'v24 MCP get_model_price cache = input x rate', path: '/mcp', status: mcpRes.status, ct: 'json', ok: okMcp, notes: okMcp ? 'model.deepinfra.cache 0.052 (deepseek-v3-2)' : `deepinfra=${JSON.stringify(gp?.model?.deepinfra)}` });
  // CSV
  const csv = await g5('/api/prices.csv');
  const lines = csv.text.trim().split('\n');
  const head = lines[0].split(',');
  const ci = head.indexOf('deepinfra_cache');
  const rowFor = (slug) => (lines.find((l) => l.startsWith(slug + ',')) ?? '').split(',');
  const okCsv = csv.status === 200 && ci >= 0 && Number(rowFor('deepseek-v3-2')[ci]) === 0.052 && rowFor('z-ai-glm-5-3')[ci] === '' && Number(rowFor('gemini-4-carbon')[ci]) === 0.8;
  push({ label: 'v24 CSV deepinfra_cache corrected, empty on absurd', path: '/api/prices.csv', status: csv.status, ct: 'text/csv', ok: okCsv, notes: okCsv ? 'deepseek-v3-2 0.052 · gemini 0.8 · glm empty' : `head has deepinfra_cache=${ci >= 0} ds=${rowFor('deepseek-v3-2')[ci]} glm=${rowFor('z-ai-glm-5-3')[ci]}` });
  // the venue page and the docs say the rate is a multiplier and null above 1
  const vn = await g5('/venues', { accept: 'text/html' });
  const okVn = vn.status === 200 && vn.text.includes('RATE MULTIPLIER') && vn.text.includes('above 1') && !/NaN|undefined/.test(vn.text);
  push({ label: 'v24 /venues note says multiplier, null above 1', path: '/venues', status: vn.status, ct: 'text/html', ok: okVn, notes: okVn ? 'units note updated' : 'MISSING the updated DeepInfra note on /venues' });
  const ab = await g5('/about', { accept: 'text/html' });
  const okAb = ab.status === 200 && ab.text.includes('RATE MULTIPLIER') && ab.text.includes('above 1');
  push({ label: 'v24 /about note says multiplier, null above 1', path: '/about', status: ab.status, ct: 'text/html', ok: okAb, notes: okAb ? 'source row updated' : 'MISSING the updated DeepInfra note on /about' });
  const ap = await g5('/api/deepinfra');
  const apj = parse(ap.text);
  const okAp = ap.status === 200 && /above 1/.test(String(apj?.note ?? '')) && /multiplier/i.test(String(apj?.note ?? ''));
  push({ label: 'v24 /api/deepinfra note says multiplier, null above 1', path: '/api/deepinfra', status: ap.status, ct: 'application/json', ok: okAp, notes: okAp ? 'note updated' : `note=${String(apj?.note ?? '').slice(0, 120)}` });
  stubFetch();
}

// ---------------- v25: cheapest_models ranks by the cheapest POSTED list price; the Surplus live spot ask in its own field ----------------
{
  const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
  // gemini-4-carbon carries a Surplus LIVE spot ask of $0.001/$0.002 (blend 0.0013) while its
  // posted list prices are Venice 5/25, OpenRouter 4/20 (blend 8) and DeepInfra 4/20 (blend 8).
  // Before v25 that live spot ask was the rank key; now it rides in spot_ask and never ranks.
  stubFetch({ surplusMarkets: { markets: [
    { model: 'gemini-4-carbon', best_trusted_input_per_1m: 1000, best_trusted_output_per_1m: 2000, best_input_per_1m: 1000, best_output_per_1m: 2000, direct_input_per_1m: 5000000, direct_output_per_1m: 25000000, best_live_discount_pct: 99.9, median_live_discount_pct: 50, num_sellers: 12, seller_count: 14, healthy_seller_count: 9, total_cap: 3666120000, discounted_liquidity_usd: 3126099930, discounted_liquidity_offer_count: 14, uncapped_discounted_offer_count: 237 },
  ] } });
  const w = (await import('../worker/index.js?verify=v25-posted-rank')).default;
  const env25 = { DB: fakeD1() };
  const g = async (path, headers = {}) => {
    const res = await w.fetch(new Request('https://app-runway.example' + path, { headers }), env25, ctx);
    return { status: res.status, ct: res.headers.get('content-type') ?? '', text: await res.text() };
  };
  const mcpPost = async (body) => {
    const res = await w.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) }), env25, ctx);
    return { status: res.status, text: await res.text() };
  };
  // MCP cheapest_models
  const cm = await mcpPost({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cheapest_models', arguments: { n: 10 } } });
  let cp = null;
  try { cp = JSON.parse(JSON.parse(cm.text).result.content[0].text); } catch { /* ignore */ }
  const models = cp?.models ?? [];
  const carbon = models.find((m) => m.slug === 'gemini-4-carbon');
  const okRank = cm.status === 200 && cp?.rank_key === 'cheapest_posted_venue_list_price'
    && /POSTED venue list price/.test(String(cp?.note ?? '')) && /spot_ask/.test(String(cp?.note ?? '')) && /antseed_offer/.test(String(cp?.note ?? ''))
    && !!cp?.antseed_offer_note && /not fillable or verified/.test(String(cp.antseed_offer_note))
    && models.length >= 1 && models.every((m) => m.spot === false && m.source !== 'surplus-spot' && m.source !== 'antseed' && ('spot_ask' in m) && ('antseed_offer' in m) && ('antseed' in m))
    && models.every((m, i) => i === 0 || models[i - 1].blend <= m.blend);
  push({ label: 'v26 MCP cheapest_models ranks by posted venue list price', path: '/mcp', status: cm.status, ct: 'json', ok: okRank, notes: okRank ? 'rank_key=cheapest_posted_venue_list_price, no model ranked on a spot ask or an AntSeed seller offer' : 'rank_key=' + cp?.rank_key + ' models=' + JSON.stringify(models.map((m) => [m.slug, m.source, m.blend, m.spot])) });
  const okSpot = !!carbon && carbon.source === 'openrouter' && carbon.blend === 8 && carbon.spot === false
    && carbon.spot_ask && carbon.spot_ask.source === 'surplus-spot' && carbon.spot_ask.spot === true
    && carbon.spot_ask.input === 0.001 && carbon.spot_ask.output === 0.002 && carbon.spot_ask.blend === 0.0013
    && carbon.spot_ask.blend < carbon.blend;
  push({ label: 'v25 spot_ask is its own field, never the rank key', path: '/mcp', status: cm.status, ct: 'json', ok: okSpot, notes: okSpot ? 'gemini-4-carbon ranked openrouter 8; spot_ask surplus-spot 0.0013 in its own field' : 'carbon=' + JSON.stringify(carbon && { source: carbon.source, blend: carbon.blend, spot: carbon.spot, spot_ask: carbon.spot_ask }) });
  const astra = models.find((m) => m.slug === 'openai-gpt-6-astra');
  const okNull = !!astra && astra.spot_ask === null && astra.spot === false;
  push({ label: 'v25 a model with no live spot ask has spot_ask: null', path: '/mcp', status: cm.status, ct: 'json', ok: okNull, notes: okNull ? 'openai-gpt-6-astra spot_ask null, never 0' : 'astra=' + JSON.stringify(astra && { spot: astra.spot, spot_ask: astra.spot_ask }) });
  const okAnt = !!astra && astra.source === 'venice' && astra.blend === 20 && astra.antseed && astra.antseed.seller === 'HallPass'
    && !!astra.antseed_offer && astra.antseed_offer.seller === 'HallPass' && astra.antseed_offer.input === 0.04
    && astra.antseed_offer.output === 0.2 && astra.antseed_offer.blend === 0.08
    && /not fillable or verified/.test(String(astra.antseed_offer.note ?? ''))
    && models[0]?.slug === 'z-ai-glm-5-3' && models[0]?.antseed_offer?.blend === 0.3;
  push({ label: 'v26 AntSeed seller offer is in its own labeled antseed_offer field, never the rank key', path: '/mcp', status: cm.status, ct: 'json', ok: okAnt, notes: okAnt ? 'astra ranked venice 20, antseed_offer HallPass 0.08 (one seller, not fillable/verified); glm #1 at posted venice 2.6875 with antseed_offer 0.3' : 'astra=' + JSON.stringify(astra && { source: astra.source, blend: astra.blend, antseed: astra.antseed, antseed_offer: astra.antseed_offer }) + ' first=' + JSON.stringify(models[0] && [models[0].slug, models[0].blend, models[0].antseed_offer]) });
  const cap = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cheapest_models', arguments: { max_price: 1 } } });
  let capP = null;
  try { capP = JSON.parse(JSON.parse(cap.text).result.content[0].text); } catch { /* ignore */ }
  const okCap = !!capP && (capP.models ?? []).every((m) => m.blend <= 1) && !(capP.models ?? []).some((m) => m.slug === 'gemini-4-carbon');
  push({ label: 'v25 max_price caps the posted rank key, not the spot ask', path: '/mcp', status: cap.status, ct: 'json', ok: okCap, notes: okCap ? 'max_price 1 excludes gemini-4-carbon (posted 8, spot 0.0013)' : 'models=' + JSON.stringify((capP?.models ?? []).map((m) => [m.slug, m.blend])) });
  // REST /api/cheapest carries the same shape
  const ch = await g('/api/cheapest?n=10');
  const chj = parse(ch.text);
  const rc = (chj?.cheapest ?? []).find((c) => c.slug === 'gemini-4-carbon');
  const rAstra = (chj?.cheapest ?? []).find((c) => c.slug === 'openai-gpt-6-astra');
  const okRest = ch.status === 200 && chj?.rank_key === 'cheapest_posted_venue_list_price' && !!chj?.antseed_offer_note
    && (chj?.cheapest ?? []).every((c) => c.spot === false && c.source !== 'antseed' && ('spot_ask' in c) && ('antseed_offer' in c) && ('antseed' in c))
    && !!rc && rc.source === 'openrouter' && rc.blend === 8 && rc.spot_ask?.source === 'surplus-spot' && rc.spot_ask?.blend === 0.0013
    && !!rAstra && rAstra.blend === 20 && rAstra.antseed_offer?.blend === 0.08 && (chj?.cheapest ?? [])[0]?.slug === 'z-ai-glm-5-3';
  push({ label: 'v26 /api/cheapest ranks by posted venue list price; antseed_offer + spot_ask separate', path: '/api/cheapest', status: ch.status, ct: 'application/json', ok: okRest, notes: okRest ? 'same shape as the MCP list: glm 2.6875 #1, carbon openrouter 8, astra 20 with antseed_offer 0.08, spot_ask 0.0013 separate' : 'carbon=' + JSON.stringify(rc && { source: rc.source, blend: rc.blend, spot: rc.spot, spot_ask: rc.spot_ask, antseed_offer: rc.antseed_offer }) });
  // /api/prices rows carry posted_cheapest, and the depth field is never a _usd name
  const pr = await g('/api/prices');
  const pj = parse(pr.text);
  const pc = (pj?.rows ?? []).find((r) => r.slug === 'gemini-4-carbon');
  const okPc = pr.status === 200 && !!pc && pc.posted_cheapest && pc.posted_cheapest.source === 'openrouter' && pc.posted_cheapest.blend === 8 && pc.posted_cheapest.spot === false;
  push({ label: 'v25 /api/prices row carries posted_cheapest', path: '/api/prices', status: pr.status, ct: 'application/json', ok: okPc, notes: okPc ? 'gemini-4-carbon posted_cheapest openrouter 8' : 'posted_cheapest=' + JSON.stringify(pc?.posted_cheapest) });
  const d = pc?.surplus?.spot?.depth;
  const okDepth = !!d && d.discounted_liquidity_raw === 3126099930 && d.discounted_liquidity_usd === undefined && /never read as USD/i.test(String(d.note ?? ''));
  push({ label: 'v25 depth has no _usd field, says raw upstream', path: '/api/prices', status: pr.status, ct: 'application/json', ok: okDepth, notes: okDepth ? 'discounted_liquidity_raw 3126099930, no _usd key, note says never read as USD' : 'depth=' + JSON.stringify(d) });
  // /api/model exposes no discounted_liquidity_usd anywhere
  const md = await g('/api/model?slug=gemini-4-carbon');
  const okModel = md.status === 200 && !md.text.includes('discounted_liquidity_usd') && md.text.includes('discounted_liquidity_raw');
  push({ label: 'v25 /api/model has no unlabeled _usd depth field', path: '/api/model', status: md.status, ct: 'application/json', ok: okModel, notes: okModel ? 'discounted_liquidity_raw only' : 'FOUND discounted_liquidity_usd in /api/model' });
  // the MCP tool description and the pages say the rank key is a posted list price
  const tl = await mcpPost({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  const cmDesc = (() => { try { return (JSON.parse(tl.text).result.tools.find((t) => t.name === 'cheapest_models').description ?? ''); } catch { return ''; } })();
  const okDesc = /POSTED VENUE list price/.test(cmDesc) && /spot_ask/.test(cmDesc) && /antseed_offer/.test(cmDesc) && /never moves a model up the list/.test(cmDesc);
  push({ label: 'v26 cheapest_models description states the venue rank key and antseed_offer', path: '/mcp', status: tl.status, ct: 'json', ok: okDesc, notes: okDesc ? 'description names the posted venue rank key, antseed_offer and spot_ask' : 'MISSING the v26 rank wording in the tool description' });
  const ad = await g('/api-docs', { accept: 'text/html' });
  const okAd = ad.status === 200 && ad.text.includes('POSTED venue list price') && ad.text.includes('spot_ask') && ad.text.includes('antseed_offer');
  push({ label: 'v26 /api-docs says ranked by posted venue list price', path: '/api-docs', status: ad.status, ct: 'text/html', ok: okAd, notes: okAd ? 'rank key + antseed_offer + spot_ask documented' : 'MISSING the posted-venue-rank wording on /api-docs' });
  const ab = await g('/about', { accept: 'text/html' });
  const okAb = ab.status === 200 && ab.text.includes('Ranked by posted venue list price') && ab.text.includes('spot_ask') && ab.text.includes('antseed_offer') && ab.text.includes('discounted_liquidity_raw');
  push({ label: 'v26 /about states the venue rank key and antseed_offer', path: '/about', status: ab.status, ct: 'text/html', ok: okAb, notes: okAb ? 'rank key + antseed_offer + spot_ask + depth note on /about' : 'MISSING the v26 notes on /about' });
  const ll = await g('/llms.txt');
  const okLl = ll.status === 200 && ll.text.includes('POSTED VENUE list price') && ll.text.includes('spot_ask') && ll.text.includes('antseed_offer') && ll.text.includes('cheapest_posted_venue_list_price');
  push({ label: 'v26 llms.txt states the posted venue rank key', path: '/llms.txt', status: ll.status, ct: 'text/plain', ok: okLl, notes: okLl ? 'llms.txt updated' : 'MISSING the posted-venue-rank wording in llms.txt' });
  stubFetch();
}

// ---------------- v31: the inference price index (GET /api/index, GET /index) ----------------
{
  const j = await get('/api/index');
  let b = null;
  try { b = JSON.parse(j.text); } catch { /* noop */ }
  const okJ = j.status === 200 && j.ct.includes('application/json') && !!b && Array.isArray(b.basket_models) && b.basket_models.length > 0 && !!b.headline && Array.isArray(b.venues) && b.venues.length === 5 && Array.isArray(b.history) && b.history.length >= 1;
  push({ label: 'v31 GET /api/index', path: '/api/index', status: j.status, ct: 'application/json', ok: okJ, notes: okJ ? `basket ${b.basket_size} models, ${b.days} stored day(s), headline $${b.headline.input_usd}/$${b.headline.output_usd}` : 'MISSING the index payload or an empty basket' });
  const pg = await get('/index');
  const okP = pg.status === 200 && pg.ct.includes('text/html') && pg.text.includes('name="viewport"') && pg.text.includes('<svg') && pg.text.includes('id="venues"') && pg.text.includes('href="/api-docs"') && pg.text.includes('href="/"');
  push({ label: 'v31 GET /index (page + inline SVG)', path: '/index', status: pg.status, ct: 'text/html', ok: okP, notes: okP ? `${pg.text.length}b, svg:${pg.text.includes('<polyline') ? 'polyline' : 'points'}` : 'MISSING viewport/svg/table/links' });
  const bad = await get('/api/index?min_venues=9');
  push({ label: 'v31 /api/index bad min_venues is 400', path: '/api/index?min_venues=9', status: bad.status, ct: 'application/json', ok: bad.status === 400, notes: bad.status === 400 ? 'honest 400' : 'NOT 400' });
  const mcpRes = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'tools/call', params: { name: 'inference_index', arguments: {} } }) }), env, ctx);
  const mcp = { status: mcpRes.status, text: await mcpRes.text() };
  let okM = false; let n = '';
  try { const p = JSON.parse(JSON.parse(mcp.text).result.content[0].text); okM = Array.isArray(p.basket_models) && !!p.headline; n = `basket ${p.basket_size}`; } catch { okM = false; }
  push({ label: 'v31 MCP inference_index', path: '/mcp', status: mcp.status, ct: 'json', ok: okM, notes: okM ? n : 'MCP tool failed' });
}

// ---------------- v32: the pinned snapshot read, the two leaderboard tables and the pricing rule ----------------
{
  const lbRes = await get('/api/leaderboard');
  let lb = null; try { lb = JSON.parse(lbRes.text); } catch { /* noop */ }
  const okLb = lbRes.status === 200 && !!lb?.snapshot?.day && !!lb?.snapshot?.read_at && !!lb?.snapshot?.snapshot_url && !!lb?.tables?.posted_list_only && !!lb?.pricing_rule;
  push({ label: 'v32 GET /api/leaderboard snapshot + tables', path: '/api/leaderboard', status: lbRes.status, ct: 'application/json', ok: okLb, notes: okLb ? `snapshot ${lb.snapshot.day} (${lb.snapshot.rows} rows); posted_list_only venues ${lb.tables.posted_list_only.venues.length}; pricing_rule` : 'MISSING snapshot/tables/pricing_rule' });
  let pinPath = null; try { const u = new URL(lb.snapshot.snapshot_url); pinPath = u.pathname + u.search; } catch { /* noop */ }
  const pr = pinPath ? await get(pinPath) : { status: 0, ct: '', text: '' };
  let pb = null; try { pb = JSON.parse(pr.text); } catch { /* noop */ }
  const okPin = pr.status === 200 && pb?.pinned === true && Array.isArray(pb.snapshot_rows) && pb.snapshot_rows.length === lb?.snapshot?.rows && pb.read_at === lb?.snapshot?.read_at;
  push({ label: 'v32 pinned GET /api/prices?snapshot=', path: pinPath ?? '-', status: pr.status, ct: 'application/json', ok: okPin, notes: okPin ? `pinned rows ${pb.snapshot_rows.length}, one read_at ${pb.read_at}` : 'pinned read missing rows or read_at' });
  const miss = await get('/api/prices?snapshot=1999-01-01');
  push({ label: 'v32 absent snapshot is 404, no fresh read', path: '/api/prices?snapshot=1999-01-01', status: miss.status, ct: 'application/json', ok: miss.status === 404, notes: miss.status === 404 ? 'explicit 404 error, no rows' : 'NOT 404' });
  const lpg = await get('/leaderboard');
  const okPg = lpg.status === 200 && lpg.text.includes('id="posted-list-only"') && lpg.text.includes('id="pricing-rule"') && lpg.text.includes('surplus.lowest') && lpg.text.includes('/api/prices?snapshot=');
  push({ label: 'v32 /leaderboard posted-list-only + rule + recount link', path: '/leaderboard', status: lpg.status, ct: 'text/html', ok: okPg, notes: okPg ? 'posted-list-only table, pricing rule, pinned link' : 'MISSING posted-list-only/rule/recount link' });
}

// ---------------- v33: the day's named finding (GET /api/finding, /finding, MCP daily_finding) ----------------
{
  const fr = await get('/api/finding');
  let fb = null; try { fb = JSON.parse(fr.text); } catch { /* noop */ }
  // v39: either a genuine both-day move was picked (model + headline), or pick/headline/change are
  // null with reasons[] and the coverage block — never a model with an invented change
  const picked33 = !!fb?.model?.slug;
  const okF = fr.status === 200 && !!fb?.basis && Array.isArray(fb?.runners) && Array.isArray(fb?.reasons) && !!fb?.coverage?.venues && 'pick' in fb && 'baseline_day' in fb && (picked33
    ? (!!fb.model.card_url && Array.isArray(fb.venues) && fb.venues.length === 5 && !!fb?.cheapest?.venue && typeof fb?.headline === 'string' && fb.headline.length > 0 && fb.headline.length < 280 && fb?.change?.vs_day !== undefined)
    : (fb.pick === null && fb.headline === null && fb.change === null && fb.venues.length === 0 && fb.reasons.length > 0 && typeof fb?.coverage?.venues?.venice?.rows_today === 'number'));
  push({ label: 'v33 GET /api/finding', path: '/api/finding', status: fr.status, ct: 'application/json', ok: okF, notes: okF ? (picked33 ? `${fb.model.name} cheapest ${fb.cheapest.venue} ${fb.cheapest.input_usd} in; ${fb.venues_listed} venues; headline ${fb.headline.length} chars` : `pick null (v39): reasons ${fb.reasons.join(', ')}`) : 'MISSING model/venues/cheapest/headline/change/basis or the v39 pick-null contract' });
  const fpg = await get('/finding');
  const okFp = fpg.status === 200 && fpg.ct.includes('text/html') && fpg.text.includes('id="finding"') && fpg.text.includes('id="rule"') && fpg.text.includes('name="viewport"');
  push({ label: 'v33 GET /finding (page)', path: '/finding', status: fpg.status, ct: 'text/html', ok: okFp, notes: okFp ? `${fpg.text.length}b, venues + change + runners + picking rule` : 'MISSING finding page sections' });
  const fbad = await get('/api/finding?day=nope');
  push({ label: 'v33 /api/finding bad day is 400', path: '/api/finding?day=nope', status: fbad.status, ct: 'application/json', ok: fbad.status === 400, notes: fbad.status === 400 ? 'honest 400' : 'NOT 400' });
  const fmiss = await get('/api/finding?day=1999-01-01');
  push({ label: 'v33 /api/finding absent day is 404', path: '/api/finding?day=1999-01-01', status: fmiss.status, ct: 'application/json', ok: fmiss.status === 404, notes: fmiss.status === 404 ? 'explicit 404, no fresh read' : 'NOT 404' });
  const fmcpRes = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 92, method: 'tools/call', params: { name: 'daily_finding', arguments: {} } }) }), env, ctx);
  const fmcp = { status: fmcpRes.status, text: await fmcpRes.text() };
  let okFm = false; let fn = '';
  try {
    const p = JSON.parse(JSON.parse(fmcp.text).result.content[0].text);
    okFm = Array.isArray(p?.reasons) && !!p?.coverage?.venues && 'pick' in p && (p.model ? (!!p.model.slug && !!p.cheapest?.venue && typeof p.headline === 'string') : (p.pick === null && p.headline === null && p.reasons.length > 0));
    fn = p.model ? `${p.model.name} cheapest ${p.cheapest.venue}` : `pick null: ${p.reasons.join(', ')}`;
  } catch { okFm = false; }
  push({ label: 'v33 MCP daily_finding', path: '/mcp', status: fmcp.status, ct: 'json', ok: okFm, notes: okFm ? fn : 'MCP tool failed' });
}

// ---------------- v34: the leaderboard pricing rule written down + computed, and the recount block ----------------
{
  const lr = await get('/api/leaderboard');
  let l = null; try { l = JSON.parse(lr.text); } catch { /* noop */ }
  const pr34 = l?.pricing_rule;
  const sbr = pr34?.surplus_lowest_below_reference;
  const okRule = lr.status === 200 && !!pr34 && /surplus\.lowest/.test(pr34.surplus ?? '') && /surplus\.reference/.test(pr34.surplus ?? '') && /one seller'?s ask/i.test(pr34.antseed ?? '') && /posted_list_only/.test(pr34.posted_list_only ?? '') && /every tied venue/i.test(pr34.ties ?? '') && /never \$0/.test(pr34.missing ?? '') && /never a rank input/.test(pr34.spot ?? '') && /cheapest_count \/ models_listed/.test(pr34.share ?? '') && !!sbr && (sbr.recorded === true ? !!sbr.input && typeof sbr.input.lowest_lt_reference === 'number' && typeof sbr.input.of === 'number' : typeof sbr.note === 'string');
  push({ label: 'v34 GET /api/leaderboard pricing_rule + computed Surplus count', path: '/api/leaderboard', status: lr.status, ct: 'application/json', ok: okRule, notes: okRule ? (sbr.recorded ? `surplus lowest < reference: input ${sbr.input.lowest_lt_reference} of ${sbr.input.of} (${sbr.input.lowest_recorded} recorded both), output ${sbr.output.lowest_lt_reference} of ${sbr.output.of}` : 'count not recorded on this snapshot (recorded:false with a reason, never 0)') : 'MISSING the full pricing rule or the computed count' });
  const rc = l?.recount;
  const okRc = !!rc && rc.request?.method === 'GET' && !!rc.request?.url && rc.request?.url === l?.snapshot?.snapshot_url && rc.read_at === l?.snapshot?.read_at && Array.isArray(rc.compare_fields) && ['venue', 'basis', 'cheapest_count', 'models_listed', 'share_cheapest_pct'].every((f) => rc.compare_fields.some((x) => x.field === f)) && /every tied venue/i.test(rc.tie_rule ?? '') && /models_listed/.test(rc.denominators?.models_listed ?? '') && Array.isArray(rc.steps) && rc.steps.length >= 5;
  push({ label: 'v34 recount block (request, fields, tie rule, denominators)', path: '/api/leaderboard', status: lr.status, ct: 'application/json', ok: okRc, notes: okRc ? `GET ${new URL(rc.request.url).pathname}${new URL(rc.request.url).search.slice(0, 60)}… · ${rc.compare_fields.length} fields · ${rc.steps.length} steps` : 'MISSING recount request/fields/tie rule/denominators' });
  if (rc?.request?.url) {
    try {
      const u = new URL(rc.request.url);
      const pin34 = await get(u.pathname + u.search);
      let p34 = null; try { p34 = JSON.parse(pin34.text); } catch { /* noop */ }
      const okPin34 = pin34.status === 200 && !!p34?.row_keys?.pl && !!p34?.row_keys?.pr && !!p34?.pricing_rule?.surplus_lowest_below_reference;
      push({ label: 'v34 pinned read carries pl/pr + the computed count', path: u.pathname + u.search, status: pin34.status, ct: 'application/json', ok: okPin34, notes: okPin34 ? 'row_keys pl/pr + pricing_rule.surplus_lowest_below_reference' : 'MISSING pl/pr row keys or the computed count' });
    } catch { /* the recount URL was unreadable: already failed above */ }
  }
  const lpg34 = await get('/leaderboard');
  const okPg34 = lpg34.status === 200 && lpg34.text.includes('id="recount"') && lpg34.text.includes('How to recount') && lpg34.text.includes('Surplus lowest vs reference') && lpg34.text.includes('models_listed') && /every tied venue/i.test(lpg34.text) && !/NaN|undefined/.test(lpg34.text);
  push({ label: 'v34 /leaderboard How to recount + computed count', path: '/leaderboard', status: lpg34.status, ct: 'text/html', ok: okPg34, notes: okPg34 ? 'How to recount section, computed Surplus count, denominators, tie rule' : 'MISSING the recount section or the computed count' });
  const mcp34Res = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 93, method: 'tools/call', params: { name: 'venue_leaderboard', arguments: {} } }) }), env, ctx);
  let okM34 = false; let m34n = '';
  try {
    const p = JSON.parse(JSON.parse(await mcp34Res.text()).result.content[0].text);
    okM34 = !!p?.recount?.snapshot_url && !!p?.pricing_rule?.surplus_lowest_below_reference && Array.isArray(p?.recount?.compare_fields);
    m34n = okM34 ? `recount ${p.recount.compare_fields.length} fields, surplus count recorded ${p.pricing_rule.surplus_lowest_below_reference.recorded}` : '';
  } catch { okM34 = false; }
  push({ label: 'v34 MCP venue_leaderboard carries the rule + recount', path: '/mcp', status: mcp34Res.status, ct: 'json', ok: okM34, notes: okM34 ? m34n : 'MCP tool missing pricing_rule/recount' });
  const docs34 = await get('/api-docs');
  const llms34 = await get('/llms.txt');
  const okDoc34 = docs34.status === 200 && docs34.text.includes('surplus_lowest_below_reference') && docs34.text.includes('recount') && llms34.status === 200 && llms34.text.includes('surplus_lowest_below_reference') && llms34.text.includes('pl=surplus.lowest');
  push({ label: 'v34 /api-docs + /llms.txt name the rule, the count and the recount', path: '/api-docs', status: docs34.status, ct: 'text/html', ok: okDoc34, notes: okDoc34 ? 'docs + llms.txt updated' : 'MISSING v34 docs' });
}

// ---------------- v35: the agent cost estimator (GET /api/cost, /cost, /card/cost/<slug>.png, MCP cost_to_run) ----------------
{
  const cr = await get('/api/cost?model=gemini-4-carbon');
  let cb = null; try { cb = JSON.parse(cr.text); } catch { /* failed below */ }
  const okC = cr.status === 200 && !!cb && cb.venues?.length === 5 && !!cb.cheapest && cb.cheapest.monthly_usd > 0
    && cb.venues.every((v) => v.listed || (v.monthly_usd === null && v.daily_usd === null)) && typeof cb.workload?.cache_hit === 'number'
    && cb.basis && cb.assumptions && cb.model?.card_url;
  push({ label: 'v35 GET /api/cost (stored snapshot, 5 venues ranked)', path: '/api/cost?model=gemini-4-carbon', status: cr.status, ct: cr.ct, ok: okC, notes: okC ? `${cb.model.slug}: cheapest ${cb.cheapest.venue} $${cb.cheapest.monthly_usd}/mo (${cb.venues_listed} venues listed); card ${new URL(cb.model.card_url).pathname}` : 'MISSING venues/cheapest/workload/basis' });
  const cr80 = await get('/api/cost?model=gemini-4-carbon&cache_hit=0.8');
  let c80 = null; try { c80 = JSON.parse(cr80.text); } catch { /* failed below */ }
  const vz0 = cb?.venues?.find((v) => v.venue === 'venice');
  const vz8 = c80?.venues?.find((v) => v.venue === 'venice');
  const okC80 = cr80.status === 200 && !!vz8 && vz8.input_basis === 'cached' && vz0 && vz0.input_basis === 'list' && vz8.monthly_usd < vz0.monthly_usd;
  push({ label: 'v35 cache_hit 0.8 applies the cached input price', path: '/api/cost?model=gemini-4-carbon&cache_hit=0.8', status: cr80.status, ct: cr80.ct, ok: okC80, notes: okC80 ? `venice list $${vz0.monthly_usd}/mo -> cached $${vz8.monthly_usd}/mo` : 'cache_hit did not change the bill or input_basis' });
  const cmiss = await get('/api/cost');
  const cunk = await get('/api/cost?model=no-such-model-xyz');
  let ub = null; try { ub = JSON.parse(cunk.text); } catch { /* failed below */ }
  const okCerr = cmiss.status === 400 && cunk.status === 400 && Array.isArray(ub?.known_slugs) && ub.known_slugs.length >= 2 && !!ub?.hint;
  push({ label: 'v35 /api/cost missing + unknown model are 400 with a hint', path: '/api/cost?model=no-such-model-xyz', status: cunk.status, ct: cunk.ct, ok: okCerr, notes: okCerr ? `missing model 400; unknown model 400 with ${ub.known_slugs.length} known slugs` : 'NOT 400 with known_slugs/hint' });
  const cpage = await get('/cost');
  const okCp = cpage.status === 200 && cpage.ct.includes('text/html') && cpage.text.includes('id="cost-model"') && cpage.text.includes('id="cost-data"') && cpage.text.includes('id="cost-tbody"') && cpage.text.includes('name="viewport"') && cpage.text.includes('/card/cost/');
  push({ label: 'v35 GET /cost (page: form + embedded data + table)', path: '/cost', status: cpage.status, ct: cpage.ct, ok: okCp, notes: okCp ? `${cpage.text.length}b, self-contained (embedded JSON + inline script), card link` : 'MISSING the form, the embedded data or the table' });
  const res = await worker.fetch(new Request('https://app-runway.example/card/cost/gemini-4-carbon.png?cache_hit=0.8', { headers: {} }), env, ctx);
  const pngBytes = new Uint8Array(await res.arrayBuffer());
  const okPng = res.status === 200 && (res.headers.get('content-type') ?? '').includes('image/png') && pngBytes.length > 2000 && pngBytes[0] === 137 && pngBytes[1] === 80;
  push({ label: 'v35 GET /card/cost/<slug>.png (code-drawn PNG)', path: '/card/cost/gemini-4-carbon.png', status: res.status, ct: res.headers.get('content-type') ?? '', ok: okPng, notes: okPng ? `${pngBytes.length}b PNG` : 'NOT a PNG' });
  const mcp35Res = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 94, method: 'tools/call', params: { name: 'cost_to_run', arguments: { model: 'gemini-4-carbon', cache_hit: 0.5 } } }) }), env, ctx);
  let okM35 = false; let m35n = '';
  try {
    const p = JSON.parse(JSON.parse(await mcp35Res.text()).result.content[0].text);
    okM35 = !!p?.cheapest?.monthly_usd && p.venues?.length === 5 && p.workload?.cache_hit === 0.5 && !!p.model?.card_url;
    m35n = okM35 ? `${p.model.slug}: cheapest ${p.cheapest.venue} $${p.cheapest.monthly_usd}/mo at cache_hit 0.5` : '';
  } catch { okM35 = false; }
  push({ label: 'v35 MCP cost_to_run', path: '/mcp', status: mcp35Res.status, ct: 'json', ok: okM35, notes: okM35 ? m35n : 'MCP tool failed or missing fields' });
  const docs35 = await get('/api-docs');
  const llms35 = await get('/llms.txt');
  const okDoc35 = docs35.status === 200 && docs35.text.includes('/api/cost') && docs35.text.includes('cost_to_run') && llms35.status === 200 && llms35.text.includes('/api/cost') && llms35.text.includes('cost_to_run') && llms35.text.includes('/card/cost/<slug>.png');
  push({ label: 'v35 /api-docs + /llms.txt name /api/cost, /cost and cost_to_run', path: '/api-docs', status: docs35.status, ct: docs35.ct, ok: okDoc35, notes: okDoc35 ? 'docs + llms.txt updated' : 'MISSING v35 docs' });
}

// ---------------- v36: the power-of-10 guard, the moved venue named, the posted list split from the ask ----------------
{
  const db36 = fakeD1();
  const env36 = { DB: db36 };
  const mk = (slug, v, o, a, d, p) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x: null, f: 0 });
  const s1 = { day: '2026-12-30', fetched_at: '2026-12-30T05:00:00.000Z', rows: [
    mk('gemini-4-carbon', [0.1, 0.4], [0.015, 0.06], [0.045, 0.18], [0.098, 0.39], null),
    mk('gpt-4o-mini', [1, 2], [2, 4], null, [4, 8], null),
    mk('acme-llm-9', [0.5, 2], null, null, null, null),
  ] };
  const s2 = { day: '2026-12-31', fetched_at: '2026-12-31T05:00:00.000Z', rows: [
    mk('gemini-4-carbon', [0.1, 0.4], [0.15, 0.6], [0.045, 0.18], [0.098, 0.39], null),
    mk('gpt-4o-mini', [3, 6], [2, 4], null, [4, 8], null),
    mk('acme-llm-9', [5, 20], null, null, null, null),
  ] };
  db36.rows.set(s1.day, { day: s1.day, json: JSON.stringify(s1), created_at: s1.fetched_at });
  db36.rows.set(s2.day, { day: s2.day, json: JSON.stringify(s2), created_at: s2.fetched_at });
  const res = await worker.fetch(new Request('https://app-runway.example/api/finding'), env36, ctx);
  const text = await res.text();
  let b = null; try { b = JSON.parse(text); } catch { /* noop */ }
  const okG = res.status === 200 && Array.isArray(b?.skipped) && b.skipped.length === 1 && b.skipped[0].slug === 'gemini-4-carbon' && b.skipped[0].venue === 'openrouter' && b.skipped[0].reason === 'exact_power_of_10_both_sides' && b.model?.name === 'gpt-4o-mini' && !!b.power_of_10_guard && b.power_of_10_scan?.count === 2;
  push({ label: 'v36 /api/finding power-of-10 guard skips the 10x move', path: '/api/finding', status: res.status, ct: 'application/json', ok: okG, notes: okG ? `${b.model.name} picked; skipped ${b.skipped[0].slug}/${b.skipped[0].venue} (10^${b.skipped[0].k_in} both sides); scan ${b.power_of_10_scan.count}/${b.power_of_10_scan.rows_compared}` : 'MISSING skipped/model/guard/scan' });
  const okS = !!b?.cheapest_posted_list && b.cheapest_posted_list.venue !== 'antseed' && !!b.cheapest_including_asks && !!b.pricing_rule && /USD per 1M tokens/.test(b.pricing_rule) && (b.cheapest_posted_list.venues_considered ?? []).every((v) => v !== 'antseed') && typeof b.pinned === 'boolean' && !!b.pinned_note && b.change?.moved_venue?.label === 'Venice' && /Venice raised/.test(b.headline || '');
  push({ label: 'v36 cheapest_posted_list vs cheapest_including_asks + moved venue', path: '/api/finding', status: res.status, ct: 'application/json', ok: okS, notes: okS ? `posted list ${b.cheapest_posted_list.label} $${b.cheapest_posted_list.input_usd}; headline names ${b.change.moved_venue.label}` : 'MISSING split claims / moved_venue / pinned_note' });
  const pin = await worker.fetch(new Request('https://app-runway.example/api/finding?day=2026-12-30'), env36, ctx);
  let pb = null; try { pb = JSON.parse(await pin.text()); } catch { /* noop */ }
  const okPin = pin.status === 200 && pb?.pinned === true && /pinned: true/.test(pb?.pinned_note ?? '');
  push({ label: 'v36 ?day pins + pinned_note', path: '/api/finding?day=2026-12-30', status: pin.status, ct: 'application/json', ok: okPin, notes: okPin ? pb.pinned_note.slice(0, 70) : 'MISSING pinned_note' });
  const pg = await worker.fetch(new Request('https://app-runway.example/finding'), env36, ctx);
  const pgt = await pg.text();
  const okPg = pg.status === 200 && pgt.includes('id="claims"') && pgt.includes('id="skipped"') && pgt.includes('exact_power_of_10_both_sides') && pgt.includes('Power-of-10 scan') && pgt.includes('seller ask');
  push({ label: 'v36 GET /finding (claims, skipped moves, scan)', path: '/finding', status: pg.status, ct: 'text/html', ok: okPg, notes: okPg ? `${pgt.length}b` : 'MISSING claims/skipped/scan' });
  const mres = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 95, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2026-12-31' } } }) }), env36, ctx);
  let okM = false; let mn = '';
  try { const p = JSON.parse(JSON.parse(await mres.text()).result.content[0].text); okM = Array.isArray(p.skipped) && p.skipped.length === 1 && !!p.cheapest_posted_list && !!p.cheapest_including_asks && !!p.pricing_rule && !!p.pinned_note && p.power_of_10_scan?.count === 2; mn = okM ? `skipped ${p.skipped.length}, scan ${p.power_of_10_scan.count}` : ''; } catch { okM = false; }
  push({ label: 'v36 MCP daily_finding', path: '/mcp', status: mres.status, ct: 'json', ok: okM, notes: okM ? mn : 'MCP tool failed or missing v36 fields' });
  const docs36 = await worker.fetch(new Request('https://app-runway.example/api-docs'), env36, ctx);
  const dt = await docs36.text();
  const okD = docs36.status === 200 && dt.includes('cheapest_posted_list') && dt.includes('cheapest_including_asks') && dt.includes('power_of_10_scan') && dt.includes('moved_venue');
  push({ label: 'v36 /api-docs names the split claims and the guard', path: '/api-docs', status: docs36.status, ct: 'text/html', ok: okD, notes: okD ? 'docs updated' : 'MISSING v36 docs' });
}

// ---------------- v37: the documented /api/cost contract (tokens_in / tokens_out / days, pricing ask vs posted list, cache_rate_available, snapshot block, diem_to_stake_per_day) ----------------
{
  const cr37 = await get('/api/cost?model=gemini-4-carbon&calls_per_day=200&tokens_in=2000&tokens_out=500&cache_hit=0.5&days=7');
  let b = null; try { b = JSON.parse(cr37.text); } catch { /* failed below */ }
  const listed37 = (b?.venues ?? []).filter((v) => v.listed);
  const ok37 = cr37.status === 200 && b?.slug === 'gemini-4-carbon' && b?.days === 7 && b?.params?.tokens_in === 2000 && b?.params?.tokens_out === 500 && b?.params?.cache_hit === 0.5 && b?.snapshot?.day && typeof b?.snapshot?.snapshot_url === 'string' && Array.isArray(b?.assumptions_list) && b?.pricing_rule
    && listed37.length >= 1 && listed37.every((v) => v.days === 7 && v.total_usd === Math.round(v.daily_usd * 7 * 1e6) / 1e6 && ['posted_list', 'ask'].includes(v.pricing) && typeof v.cache_rate_available === 'boolean' && typeof v.cheapest === 'boolean')
    && b?.cheapest_posted_list?.pricing === 'posted_list' && b.cheapest_posted_list.venue !== 'antseed' && !!b?.most_expensive && typeof b?.diem_to_stake_per_day === 'number' && b.diem_to_stake_per_day === Math.max(1, Math.ceil(b.cheapest.daily_usd - 1e-9));
  push({ label: 'v37 /api/cost documented args + v37 payload', path: '/api/cost?model=gemini-4-carbon&calls_per_day=200&tokens_in=2000&tokens_out=500&cache_hit=0.5&days=7', status: cr37.status, ct: cr37.ct, ok: ok37, notes: ok37 ? `cheapest ${b.cheapest.venue} (${b.cheapest.pricing}) $${b.cheapest.total_usd}/7d; posted list ${b.cheapest_posted_list.venue}; ${b.diem_to_stake_per_day} staked DIEM/day; savings ${b.savings_percent}%` : 'MISSING v37 fields (params/snapshot/days/pricing/total_usd/diem)' });
  const ask37 = (b?.venues ?? []).find((v) => v.venue === 'antseed');
  const noCache37 = listed37.filter((v) => v.cache_rate_available === false);
  const okAsk = !!ask37 && ask37.pricing === 'ask' && noCache37.every((v) => v.cached_input_price === null && v.input_basis === 'list');
  push({ label: 'v37 AntSeed is an ask; no cached rate means no discount', path: '/api/cost', status: cr37.status, ct: cr37.ct, ok: okAsk, notes: okAsk ? `antseed pricing=ask (${ask37.listed ? 'listed' : 'not listed'}); ${noCache37.length} listed venue(s) without a cached price billed on list input` : 'AntSeed not labelled ask, or a venue without a cached price claimed a discount' });
  const bad37 = await get('/api/cost?model=gemini-4-carbon&days=0');
  let bb = null; try { bb = JSON.parse(bad37.text); } catch { /* failed below */ }
  push({ label: 'v37 /api/cost days out of range is 400', path: '/api/cost?model=gemini-4-carbon&days=0', status: bad37.status, ct: bad37.ct, ok: bad37.status === 400 && /days must be a number from 1 to 365/.test(bb?.error ?? ''), notes: bad37.status === 400 ? 'days=0 -> 400 with the range' : 'NOT 400' });
  const cp37 = await get('/cost?model=gemini-4-carbon&days=7');
  const okCp37 = cp37.status === 200 && cp37.text.includes('id="cost-days"') && cp37.text.includes('id="cost-diem"') && cp37.text.includes('id="cost-rule-v37"') && cp37.text.includes('total (7d)');
  push({ label: 'v37 GET /cost (days input, DIEM line, pricing caveats)', path: '/cost?model=gemini-4-carbon&days=7', status: cp37.status, ct: cp37.ct, ok: okCp37, notes: okCp37 ? `${cp37.text.length}b, horizon + diem + v37 rule` : 'MISSING days input / diem line / v37 caveats' });
  const mcp37 = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 96, method: 'tools/call', params: { name: 'cost_to_run', arguments: { model: 'gemini-4-carbon', calls_per_day: 200, tokens_in: 2000, tokens_out: 500, cache_hit: 0.5, days: 7 } } }) }), env, ctx);
  let okM37 = false; let m37n = '';
  try {
    const p = JSON.parse(JSON.parse(await mcp37.text()).result.content[0].text);
    okM37 = p?.params?.days === 7 && p?.days === 7 && p?.params?.tokens_in === 2000 && !!p?.snapshot?.day && typeof p?.diem_to_stake_per_day === 'number' && p?.cheapest_posted_list?.pricing === 'posted_list' && p?.venues?.find((v) => v.venue === 'antseed')?.pricing === 'ask';
    m37n = okM37 ? `days 7, tokens_in 2000, ${p.diem_to_stake_per_day} staked DIEM/day` : '';
  } catch { okM37 = false; }
  push({ label: 'v37 MCP cost_to_run (tokens_in/tokens_out/days)', path: '/mcp', status: mcp37.status, ct: 'json', ok: okM37, notes: okM37 ? m37n : 'MCP tool failed or missing v37 fields' });
  const docs37 = await get('/api-docs');
  const llms37 = await get('/llms.txt');
  const okD37 = docs37.status === 200 && docs37.text.includes('diem_to_stake_per_day') && docs37.text.includes('cache_rate_available') && llms37.status === 200 && llms37.text.includes('diem_to_stake_per_day') && llms37.text.includes('days=30');
  push({ label: 'v37 /api-docs + /llms.txt name the v37 contract', path: '/api-docs', status: docs37.status, ct: docs37.ct, ok: okD37, notes: okD37 ? 'docs + llms.txt updated' : 'MISSING v37 docs' });
}

// ---------------- v38: the price history behind the daily finding (GET /api/history?model=&days=, /history, MCP price_history) ----------------
{
  const db38 = fakeD1();
  const env38 = { DB: db38 };
  const mk = (slug, vv, o, a, d, p, x = null, f = 0) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v: vv, o, a, d, p, x, f });
  const days38 = [
    { day: '2026-12-26', fetched_at: '2026-12-26T05:00:00.000Z', rows: [mk('gemini-4-carbon', [5, 25], null, null, null, null)] },
    { day: '2026-12-27', fetched_at: '2026-12-27T05:00:00.000Z', rows: [mk('gemini-4-carbon', [5, 25], [4, 20], [0.045, 0.18], null, null)] },
    // 2026-12-28: no stored snapshot (a gap inside the window)
    { day: '2026-12-29', fetched_at: '2026-12-29T05:00:00.000Z', rows: [mk('gemini-4-carbon', [3, 15], [4, 20], [0.045, 0.18], [4, 20], [5, 25])] },
    { day: '2026-12-30', fetched_at: '2026-12-30T05:00:00.000Z', rows: [mk('gemini-4-carbon', [3, 15], [2, 10], [0.045, 0.18], [4, 20], [5, 25])] },
  ];
  for (const d of days38) db38.rows.set(d.day, { day: d.day, json: JSON.stringify(d), created_at: d.fetched_at });
  const hr = await worker.fetch(new Request('https://app-runway.example/api/history?model=gemini-4-carbon&days=30'), env38, ctx);
  let hb = null; try { hb = JSON.parse(await hr.text()); } catch { /* noop */ }
  const okH = hr.status === 200 && hb?.slug === 'gemini-4-carbon' && hb.days?.length === 5 && hb.days[2].day === '2026-12-28' && hb.days[2].stored === false && hb.days[2].venues.venice.input === null && /no snapshot/.test(hb.days[2].venues.venice.missing_reason || '') && hb.days[2].cheapest_posted_list === null && hb.summary?.cheapest_posted_list_change_over_window?.pct === -60 && hb.summary?.venue_that_changed_cheapest?.day === '2026-12-30' && hb.summary?.venue_days_cheapest_posted_list?.venice === 2 && hb.summary?.spread_now?.pct === 150 && hb.snapshot?.fresh_read === false;
  push({ label: 'v38 /api/history?model= (series, gap null never 0, summary)', path: '/api/history?model=gemini-4-carbon&days=30', status: hr.status, ct: (hr.headers.get('content-type') || '-'), ok: okH, notes: okH ? `${hb.days.length} days (${hb.summary.stored_days} stored + ${hb.summary.gap_days} gap), change ${hb.summary.cheapest_posted_list_change_over_window.pct}%, venue changed ${hb.summary.venue_that_changed_cheapest.day}, spread ${hb.summary.spread_now.pct}%` : 'MISSING series / gap null / summary' });
  const hclamp = await worker.fetch(new Request('https://app-runway.example/api/history?model=gemini-4-carbon&days=2'), env38, ctx);
  let cb = null; try { cb = JSON.parse(await hclamp.text()); } catch { /* noop */ }
  const hunk = await worker.fetch(new Request('https://app-runway.example/api/history?model=no-such-model-xyz'), env38, ctx);
  const hempty = await worker.fetch(new Request('https://app-runway.example/api/history?model=gemini-4-carbon'), { DB: fakeD1() }, ctx);
  const okHe = hclamp.status === 200 && cb?.params?.days === 7 && cb?.params?.clamped === true && hunk.status === 404 && hempty.status === 503;
  push({ label: 'v38 /api/history days clamped 7..90, unknown 404, no snapshot 503', path: '/api/history?model=gemini-4-carbon&days=2', status: `${hclamp.status}/${hunk.status}/${hempty.status}`, ct: (hclamp.headers.get('content-type') || '-'), ok: okHe, notes: okHe ? `days=2 -> ${cb.params.days} (clamped), unknown 404, no snapshot 503` : 'CLAMP / 404 / 503 mismatch' });
  const hp = await worker.fetch(new Request('https://app-runway.example/history?model=gemini-4-carbon&days=30'), env38, ctx);
  const hpt = await hp.text();
  const okHp = hp.status === 200 && (hp.headers.get('content-type') || '').includes('text/html') && hpt.includes('id="history-lines"') && hpt.includes('id="history-chart"') && hpt.includes('id="history-table"') && hpt.includes('id="history-legend"') && hpt.includes('<svg') && /<div class="scroll"><table/.test(hpt) && hpt.includes('cheapest posted list:') && !/\bfetch\s*\(/.test(hpt);
  push({ label: 'v38 GET /history (plain words, SVG chart, table in .scroll, no fetch)', path: '/history?model=gemini-4-carbon&days=30', status: hp.status, ct: (hp.headers.get('content-type') || '-'), ok: okHp, notes: okHp ? `${hpt.length}b, server-rendered, chart + table + legend` : 'MISSING lines / chart / table / legend' });
  const mres38 = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 97, method: 'tools/call', params: { name: 'price_history', arguments: { model: 'gemini-4-carbon', days: 30 } } }) }), env38, ctx);
  let okM38 = false; let m38n = '';
  try {
    const p = JSON.parse(JSON.parse(await mres38.text()).result.content[0].text);
    okM38 = p?.slug === 'gemini-4-carbon' && Array.isArray(p.days) && p.days.length >= 4 && p.days.some((d) => d.day === '2026-12-28' && d.stored === false && d.venues?.venice?.input === null) && typeof p.summary?.spread_now?.pct === 'number' && p.snapshot?.fresh_read === false;
    m38n = okM38 ? `${p.days.length} days, gap day null, spread ${p.summary.spread_now.pct}%` : '';
  } catch { okM38 = false; }
  push({ label: 'v38 MCP price_history', path: '/mcp', status: mres38.status, ct: 'json', ok: okM38, notes: okM38 ? m38n : 'MCP tool failed or missing v38 fields' });
  const docs38 = await get('/api-docs');
  const llms38 = await get('/llms.txt');
  const okD38 = docs38.status === 200 && docs38.text.includes('/api/history?model=') && docs38.text.includes('/history') && docs38.text.includes('price_history') && llms38.status === 200 && llms38.text.includes('/api/history?model=<slug>') && llms38.text.includes('price_history {model, days?}');
  push({ label: 'v38 /api-docs + /llms.txt name /api/history?model=, /history and price_history', path: '/api-docs', status: docs38.status, ct: docs38.ct, ok: okD38, notes: okD38 ? 'docs + llms.txt updated' : 'MISSING v38 docs' });
}

// ---------------- v39: the both-days rule — the 12-30 (0 DeepInfra, 0 Surplus rows) vs 12-31 pair ----------------
{
  const db39 = fakeD1();
  const env39 = { DB: db39 };
  const row39 = (slug, v = null, o = null, a = null, d = null, p = null) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x: null, f: 0 });
  const snap39 = (day, rows) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows });
  const prev39 = snap39('2026-12-30', [
    row39('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24]),
    row39('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4]),
  ]);
  const cur39 = snap39('2026-12-31', [
    row39('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]),
    row39('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  ]);
  for (const sn of [prev39, cur39]) db39.rows.set(sn.day, { day: sn.day, json: JSON.stringify(sn), created_at: sn.fetched_at });
  const res39 = await worker.fetch(new Request('https://app-runway.example/api/finding'), env39, ctx);
  let b39 = null; try { b39 = JSON.parse(await res39.text()); } catch { /* noop */ }
  const cov39 = b39?.coverage?.venues;
  const ok39 = res39.status === 200 && b39?.pick === null && b39?.model === null && b39?.headline === null && b39?.change === null && Array.isArray(b39?.reasons)
    && b39.reasons.includes('no_both_day_venue_cheapest_move') && b39.reasons.includes('venues_added_unpriced') && b39.reasons.includes('coverage_growth')
    && !!cov39 && cov39.deepinfra.rows_prev_day === 0 && cov39.deepinfra.rows_today === 2 && cov39.deepinfra.rows_both_days === 0 && cov39.deepinfra.appeared_today === true
    && cov39.surplus.rows_prev_day === 0 && cov39.surplus.rows_today === 2 && cov39.venice.rows_prev_day === 2 && cov39.venice.rows_today === 2 && cov39.venice.rows_both_days === 2;
  push({ label: 'v39 /api/finding: appearing venues are not a change (pick null + reasons + coverage)', path: '/api/finding', status: res39.status, ct: 'application/json', ok: ok39, notes: ok39 ? `pick null; reasons ${b39.reasons.join(', ')}; deepinfra prev ${cov39.deepinfra.rows_prev_day} today ${cov39.deepinfra.rows_today} both ${cov39.deepinfra.rows_both_days}` : 'MISSING pick null / reasons / venues_added / coverage' });
  const pg39 = await worker.fetch(new Request('https://app-runway.example/finding'), env39, ctx);
  const pgt39 = await pg39.text();
  const okPg39 = pg39.status === 200 && pgt39.includes('id="nopick"') && pgt39.includes('no_both_day_venue_cheapest_move') && pgt39.includes('id="coverage"') && pgt39.includes('appeared today') && !pgt39.includes('id="fd-headline"');
  push({ label: 'v39 GET /finding (no-pick page: reasons + coverage)', path: '/finding', status: pg39.status, ct: 'text/html', ok: okPg39, notes: okPg39 ? `${pgt39.length}b` : 'MISSING the no-pick page or the coverage panel' });
  // a genuine both-day move on the same pair is still picked and named
  const cur39b = snap39('2026-12-31', [
    row39('deepseek-v4-flash-0731', [0.09, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]),
    row39('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  ]);
  db39.rows.set('2026-12-31', { day: '2026-12-31', json: JSON.stringify(cur39b), created_at: cur39b.fetched_at });
  const res39b = await worker.fetch(new Request('https://app-runway.example/api/finding'), env39, ctx);
  let b39b = null; try { b39b = JSON.parse(await res39b.text()); } catch { /* noop */ }
  const ok39b = res39b.status === 200 && b39b?.pick?.slug === 'deepseek-v4-flash-0731' && b39b?.model?.slug === 'deepseek-v4-flash-0731' && b39b?.change?.moved_venue?.venue === 'venice'
    && b39b?.change?.cheapest_posted_list_change_kind === 'moved' && (b39b?.change?.venues_added ?? []).includes('deepinfra') && (b39b?.change?.venues_added ?? []).includes('surplus')
    && typeof b39b?.headline === 'string' && /Venice cut deepseek-v4-flash-0731/.test(b39b.headline);
  push({ label: 'v39 /api/finding: a genuine both-day move is picked and the mover named', path: '/api/finding', status: res39b.status, ct: 'application/json', ok: ok39b, notes: ok39b ? `${b39b.model.name} picked; moved ${b39b.change.moved_venue.label}; venues_added ${b39b.change.venues_added.join(', ')}` : 'MISSING the v39 pick or moved venue' });
  const m39 = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 98, method: 'tools/call', params: { name: 'daily_finding', arguments: { day: '2026-12-31' } } }) }), env39, ctx);
  let okM39 = false; let n39 = '';
  try { const t = JSON.parse(JSON.parse(await m39.text()).result.content[0].text); okM39 = t?.pick?.slug === 'deepseek-v4-flash-0731' && t?.change?.cheapest_posted_list_change_kind === 'moved' && !!t?.coverage?.venues && Array.isArray(t?.reasons) && t.reasons.length === 0; n39 = okM39 ? `${t.pick.slug} picked, reasons []` : ''; } catch { okM39 = false; }
  push({ label: 'v39 MCP daily_finding (both-day contract)', path: '/mcp', status: m39.status, ct: 'json', ok: okM39, notes: okM39 ? n39 : 'MCP tool failed or missing v39 fields' });
  const docs39 = await worker.fetch(new Request('https://app-runway.example/api-docs'), env39, ctx);
  const llms39 = await worker.fetch(new Request('https://app-runway.example/llms.txt'), env39, ctx);
  const dt39 = await docs39.text(); const lt39 = await llms39.text();
  const okD39 = docs39.status === 200 && dt39.includes('tie_added') && dt39.includes('rows_both_days') && dt39.includes('no_both_day_venue_cheapest_move') && llms39.status === 200 && lt39.includes('tie_added') && lt39.includes('rows_both_days') && lt39.includes('no_both_day_venue_cheapest_move');
  push({ label: 'v39 /api-docs + /llms.txt name the both-days rule, reasons and coverage', path: '/api-docs', status: docs39.status, ct: 'text/html', ok: okD39, notes: okD39 ? 'docs + llms.txt updated' : 'MISSING v39 docs' });
}

// ---------------- v40: the venue spread — pairs from the stored snapshot, AntSeed in ask_included ----------------
{
  const db40 = fakeD1();
  const env40 = { DB: db40 };
  const row40 = (slug, v = null, o = null, a = null, d = null, p = null) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x: null, f: 0 });
  const snap40 = (day, rows) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows });
  const prev40 = snap40('2026-12-30', [
    row40('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24]),
    row40('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4]),
  ]);
  const cur40 = snap40('2026-12-31', [
    row40('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.098, 0.48]),
    row40('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  ]);
  for (const sn of [prev40, cur40]) db40.rows.set(sn.day, { day: sn.day, json: JSON.stringify(sn), created_at: sn.fetched_at });
  const res40 = await worker.fetch(new Request('https://app-runway.example/api/spread?basis=input'), env40, ctx);
  let b40 = null; try { b40 = JSON.parse(await res40.text()); } catch { /* noop */ }
  const p40 = (k) => (b40?.pairs ?? []).find((p) => p.pair === k);
  const ok40 = res40.status === 200 && Array.isArray(b40?.pairs) && b40.pairs.length === 6 && b40.pairs.every((p) => !p.pair.includes('antseed'))
    && p40('venice:openrouter')?.n_models === 2 && p40('venice:openrouter')?.ties === 2 && p40('venice:openrouter')?.median_gap_pct === 0
    && p40('openrouter:deepinfra')?.cheaper_a === 1 && p40('openrouter:deepinfra')?.cheaper_b === 1 && p40('openrouter:deepinfra')?.median_gap_pct === 1.7
    && p40('venice:surplus')?.change_vs_previous_day?.overlap_models === 0 && typeof p40('venice:surplus')?.change_vs_previous_day?.reason === 'string'
    && b40?.coverage?.venues?.surplus?.models_in_snapshot === 2 && b40?.source?.fresh_read === false && typeof b40?.headline === 'string'
    && !!b40?.ask_included && Array.isArray(b40.ask_included.pairs);
  push({ label: 'v40 /api/spread: pairs from the stored snapshot, AntSeed out of pairs[], both-days change', path: '/api/spread?basis=input', status: res40.status, ct: 'application/json', ok: ok40, notes: ok40 ? `${b40.pairs.length} pairs; headline pair ${b40.headline_pair?.pair}` : 'MISSING v40 spread fields' });
  const pg40 = await worker.fetch(new Request('https://app-runway.example/spread?basis=input'), env40, ctx);
  const pgt40 = await pg40.text();
  const okPg40 = pg40.status === 200 && pgt40.includes('id="spread-table"') && pgt40.includes('id="spread-chart"') && pgt40.includes('<svg') && pgt40.includes('id="spread-data"') && pgt40.includes('id="spread-asks"');
  push({ label: 'v40 GET /spread (chart, pair table, top gaps, ask section, JSON blob)', path: '/spread', status: pg40.status, ct: (pg40.headers.get('content-type') || '-'), ok: okPg40, notes: okPg40 ? `${pgt40.length}b` : 'MISSING the spread page sections' });
  const card40 = await worker.fetch(new Request('https://app-runway.example/card/venue-spread.svg?basis=input'), env40, ctx);
  const cardt40 = await card40.text();
  const okCard40 = card40.status === 200 && (card40.headers.get('content-type') || '').includes('image/svg+xml') && cardt40.includes('Venue spread');
  push({ label: 'v40 /card/venue-spread.svg (the headline pair drawn in code)', path: '/card/venue-spread.svg', status: card40.status, ct: (card40.headers.get('content-type') || '-'), ok: okCard40, notes: okCard40 ? `${cardt40.length}b` : 'MISSING the venue-spread card' });
  const m40 = await worker.fetch(new Request('https://app-runway.example/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'venue_spread', arguments: { basis: 'input', snapshot: '2026-12-31' } } }) }), env40, ctx);
  let okM40 = false; let n40 = '';
  try { const t = JSON.parse(JSON.parse(await m40.text()).result.content[0].text); okM40 = Array.isArray(t?.pairs) && t.pairs.length === 6 && t?.snapshot?.day === '2026-12-31' && !!t?.ask_included; n40 = okM40 ? `${t.pairs.length} pairs, day ${t.snapshot.day}` : ''; } catch { okM40 = false; }
  push({ label: 'v40 MCP venue_spread', path: '/mcp', status: m40.status, ct: 'json', ok: okM40, notes: okM40 ? n40 : 'MCP tool failed or missing v40 fields' });
  const docs40 = await get('/api-docs');
  const llms40 = await get('/llms.txt');
  const okD40 = docs40.status === 200 && docs40.text.includes('/api/spread') && docs40.text.includes('venue_spread') && docs40.text.includes('ask_included') && llms40.status === 200 && llms40.text.includes('/api/spread') && llms40.text.includes('venue_spread') && llms40.text.includes('ask_included');
  push({ label: 'v40 /api-docs + /llms.txt name /api/spread, /spread, venue_spread and ask_included', path: '/api-docs', status: docs40.status, ct: docs40.ct, ok: okD40, notes: okD40 ? 'docs + llms.txt updated' : 'MISSING v40 docs' });
}

// ---------------- v41: the code-drawn finding card (/card/finding.svg|png) ----------------
{
  const db41 = fakeD1();
  const env41 = { DB: db41 };
  const row41 = (slug, v = null, o = null, a = null, d = null, p = null) => ({ k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x: null, f: 0 });
  const snap41 = (day, rows) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows });
  const prev41 = snap41('2026-12-30', [row41('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.2, 0.8], [0.13, 0.52])]);
  const cur41 = snap41('2026-12-31', [row41('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.12, 0.24], [0.1, 0.4], [0.13, 0.52])]);
  for (const sn of [prev41, cur41]) db41.rows.set(sn.day, { day: sn.day, json: JSON.stringify(sn), created_at: sn.fetched_at });
  const find41 = await worker.fetch(new Request('https://app-runway.example/api/finding?snapshot=2026-12-31'), env41, ctx);
  let b41 = null; try { b41 = JSON.parse(await find41.text()); } catch { /* noop */ }
  const ok41 = find41.status === 200 && b41?.pick?.slug === 'gpt-4o-mini' && typeof b41?.card_url === 'string' && b41.card_url.includes('/card/finding.png?snapshot=2026-12-31&read_at=') && typeof b41?.card_svg_url === 'string' && b41.card_svg_url.includes('/card/finding.svg?snapshot=2026-12-31&read_at=');
  push({ label: 'v41 /api/finding?snapshot= carries card_url / card_svg_url pinned to the snapshot', path: '/api/finding?snapshot=2026-12-31', status: find41.status, ct: 'application/json', ok: ok41, notes: ok41 ? `${b41.pick.slug} picked; card pinned to day ${b41.day}` : 'MISSING card_url / card_svg_url' });
  const card41 = await worker.fetch(new Request('https://app-runway.example/card/finding.svg?snapshot=2026-12-31'), env41, ctx);
  const cardt41 = await card41.text();
  const okC41 = card41.status === 200 && (card41.headers.get('content-type') || '').includes('image/svg+xml') && cardt41.includes('gpt-4o-mini') && cardt41.includes('cheapest posted list: DeepInfra') && cardt41.includes('app-runway.automato.workers.dev') && cardt41.includes('AntSeed') && cardt41.includes('ask');
  push({ label: 'v41 /card/finding.svg (the day\'s finding drawn in code)', path: '/card/finding.svg', status: card41.status, ct: (card41.headers.get('content-type') || '-'), ok: okC41, notes: okC41 ? `${cardt41.length}b` : 'MISSING the finding card' });
  const png41 = await worker.fetch(new Request('https://app-runway.example/card/finding.png?snapshot=2026-12-31'), env41, ctx);
  const pngb41 = new Uint8Array(await png41.arrayBuffer());
  const okP41 = png41.status === 200 && (png41.headers.get('content-type') || '').includes('image/png') && pngb41[0] === 0x89 && pngb41[1] === 0x50 && pngb41[2] === 0x4e && pngb41[3] === 0x47 && pngb41.length > 2000;
  push({ label: 'v41 /card/finding.png (1200x630 PNG, no image model)', path: '/card/finding.png', status: png41.status, ct: (png41.headers.get('content-type') || '-'), ok: okP41, notes: okP41 ? `${pngb41.length}b` : 'MISSING the finding card PNG' });
  const miss41 = await worker.fetch(new Request('https://app-runway.example/card/finding.svg?snapshot=2020-01-01'), env41, ctx);
  const okM41 = miss41.status === 404;
  push({ label: 'v41 /card/finding.svg: a pin that is not stored is 404, never a card of zeros', path: '/card/finding.svg', status: miss41.status, ct: (miss41.headers.get('content-type') || '-'), ok: okM41, notes: okM41 ? '404 with available' : 'expected 404' });
  const docs41 = await get('/api-docs');
  const llms41 = await get('/llms.txt');
  const okD41 = docs41.status === 200 && docs41.text.includes('/card/finding.png') && docs41.text.includes('card_url') && llms41.status === 200 && llms41.text.includes('/card/finding.png') && llms41.text.includes('card_svg_url');
  push({ label: 'v41 /api-docs + /llms.txt name /card/finding.png and card_url', path: '/api-docs', status: docs41.status, ct: docs41.ct, ok: okD41, notes: okD41 ? 'docs + llms.txt updated' : 'MISSING v41 docs' });
}

// ---------------- a second pass with every upstream failing: no page 500s, no zero claim ----------------
{
  globalThis.fetch = async () => new Response('down', { status: 503 });
  const env2 = { DB: fakeD1() };
  const worker2 = (await import('../worker/index.js?verify=fail')).default;
  const bad = [];
  for (const p of ['/', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes', '/calculator', '/mcp', '/llms.txt', '/sitemap.xml', '/feed.xml', '/chart/gap.svg', '/chart/changes.svg', '/card/brief.svg', '/card/brief.png', '/api/health', '/api/prices', '/api/changes', '/api/usage', '/api/stats', '/index', '/api/index']) {
    const res = await worker2.fetch(new Request('https://app-runway.example' + p), env2, ctx);
    await res.text();
    // /api/index is the one honest 503 here: with no stored snapshot and no live rows there is no
    // index to show, and it answers {"error": ...} (unavailable), never a payload of zeros
    if (res.status >= 500 && !(p === '/api/index' && res.status === 503)) bad.push(`${p}:${res.status}`);
  }
  push({ label: 'all upstreams down: no 5xx', path: '26 routes', status: bad.length ? '5xx' : 'ok', ct: '-', ok: bad.length === 0, notes: bad.length ? bad.join(' ') : 'every page still renders (unavailable, never 0 or 500); /api/index says 503 unavailable, never zeros' });
}

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
for (const r of results) {
  if (quiet && r.ok) continue;
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${String(r.status).padEnd(15)} ${r.ct.padEnd(18)} ${r.label.padEnd(34)} ${String(r.path).padEnd(34)} ${r.notes}`);
}
console.log(`\n${pass} ok, ${fail} fail, ${results.length} checks`);
process.exit(fail ? 1 : 0);
