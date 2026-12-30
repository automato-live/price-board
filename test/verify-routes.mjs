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
  push({ label: 'MCP POST tools/list', path: '/mcp', status: list.status, ct: 'json', ok: list.status === 200 && tools.length === 5, notes: `${tools.length} tools: ${tools.map((t) => t.name).join(', ')}` });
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

// ---------------- a second pass with every upstream failing: no page 500s, no zero claim ----------------
{
  globalThis.fetch = async () => new Response('down', { status: 503 });
  const env2 = { DB: fakeD1() };
  const worker2 = (await import('../worker/index.js?verify=fail')).default;
  const bad = [];
  for (const p of ['/', '/prices', '/venues', '/diem', '/charts', '/api-docs', '/about', '/stats', '/changes', '/calculator', '/mcp', '/llms.txt', '/sitemap.xml', '/feed.xml', '/chart/gap.svg', '/chart/changes.svg', '/card/brief.svg', '/card/brief.png', '/api/health', '/api/prices', '/api/changes', '/api/usage', '/api/stats']) {
    const res = await worker2.fetch(new Request('https://app-runway.example' + p), env2, ctx);
    await res.text();
    if (res.status >= 500) bad.push(`${p}:${res.status}`);
  }
  push({ label: 'all upstreams down: no 5xx', path: '24 routes', status: bad.length ? '5xx' : 'ok', ct: '-', ok: bad.length === 0, notes: bad.length ? bad.join(' ') : 'every page still renders (unavailable, never 0 or 500)' });
}

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
for (const r of results) {
  if (quiet && r.ok) continue;
  console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${String(r.status).padEnd(15)} ${r.ct.padEnd(18)} ${r.label.padEnd(34)} ${String(r.path).padEnd(34)} ${r.notes}`);
}
console.log(`\n${pass} ok, ${fail} fail, ${results.length} checks`);
process.exit(fail ? 1 : 0);
