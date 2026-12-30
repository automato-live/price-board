// node test/page.test.mjs — the server-rendered landing page at GET / (v17).
//
// The old single-page dashboard (public/index.html) was removed: GET / is now always the worker's
// landing page from worker/site-pages.js inside the shared shell (worker/site.js). This suite boots
// worker/index.js against the shared stubbed upstreams and checks the landing page's structure,
// title/h1, the 10-link nav, links to every page and the daily brief, that no old-dashboard markup
// remains, that no static asset is consulted for / even when an ASSETS binding is present, and that
// the page loads nothing from outside (one inline script, no external stylesheet).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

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

stubFetch();
const worker = (await import('../worker/index.js')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (path, headers = {}) => {
  const res = await worker.fetch(new Request('https://app-runway.example' + path, { headers }), env, ctx);
  const text = await res.text();
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text };
};

const LANDING_TITLE = 'Inference price board — Venice vs OpenRouter vs AntSeed vs Surplus';
const LANDING_H1 = '<h1>What AI inference costs, <em>on every venue.</em></h1>';
const NAV = [
  ['/', 'Overview'], ['/prices', 'Prices'], ['/venues', 'Venues'], ['/diem', 'DIEM'],
  ['/changes', 'Changes'], ['/stats', 'Stats'], ['/calculator', 'Calculator'],
  ['/charts', 'Charts'], ['/api-docs', 'API'], ['/about', 'About'],
];
const PAGE_LINKS = ['/prices', '/venues', '/diem', '/changes', '/stats', '/calculator', '/charts', '/api-docs', '/about', '/api/daily-brief'];

const landing = await get('/');

await test('GET / answers 200 HTML as the server-rendered landing page (no static index.html)', async () => {
  assert.equal(landing.status, 200);
  assert.ok(landing.ct.includes('text/html'));
  assert.ok(landing.text.startsWith('<!doctype html>'));
  assert.ok(landing.text.includes(`<title>${LANDING_TITLE}</title>`), 'the landing title');
  assert.ok(landing.text.includes(LANDING_H1), 'the landing h1');
  assert.ok(!existsSync(new URL('../public/index.html', import.meta.url)), 'public/index.html is removed');
  assert.ok(existsSync(new URL('../public/card.png', import.meta.url)), 'public/card.png is kept');
});

await test('the landing page is inside the shared shell with the 10-link nav and Overview active', async () => {
  const t = landing.text;
  assert.ok(t.includes('class="navbar"'), 'the shared nav');
  for (const [href, label] of NAV) {
    assert.ok(t.includes(`<a href="${href}"`), `nav links ${href}`);
    assert.ok(new RegExp(`>\\s*${label}\\s*<`).test(t), `nav prints ${label}`);
  }
  assert.ok(t.includes('href="/" aria-current="page"'), 'Overview is marked active');
  assert.ok(t.includes('class="crumbs"'), 'breadcrumbs render');
  assert.ok(t.includes('<footer class="site">'), 'the shared footer');
  assert.ok(t.includes('id="brief"') && t.includes('id="index-panel"'), 'the brief and the index panel render');
  assert.ok(t.includes('id="links"'), 'the page links grid renders');
});

await test('the landing page links every page and the daily brief', async () => {
  const t = landing.text;
  for (const href of PAGE_LINKS) {
    assert.ok(t.includes(`class="linkcard" href="${href}"`), `the page grid links ${href}`);
  }
  assert.ok(t.includes('href="/api/daily-brief"'), 'the daily brief is linked');
  assert.ok(t.includes('/card/brief.svg'), 'the brief card is named');
  assert.ok(t.includes('href="/mcp"') && t.includes('MCP for agents'), 'the MCP install page is linked');
  assert.ok(t.includes('POST /mcp'), 'the MCP endpoint is named');
});

await test('the landing page is NOT the old static dashboard', async () => {
  const t = landing.text;
  for (const old of ['What AI inference costs, <em>on-chain.</em>', 'id="api-list"', 'id="tbody"', 'id="cheap-list"', 'id="model-panel"', 'id="table"', 'id="q"']) {
    assert.ok(!t.includes(old), `old dashboard markup is gone: ${old}`);
  }
  assert.ok(!t.includes('static board'), 'no static asset is served');
});

await test('the landing page has one inline script and loads nothing from outside', async () => {
  const t = landing.text;
  const scripts = [...t.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'exactly one script tag (the nav search helper)');
  assert.ok(!/src=/.test(scripts[0][0]), 'the script is inline');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(t), 'no external stylesheet');
  assert.ok(t.includes('name="viewport"'), 'mobile viewport');
  assert.doesNotThrow(() => new Function(scripts[0][1]), 'the inline script parses');
  const external = [...t.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => /^https?:/.test(u));
  assert.equal(external.length, 0, `no external href/src, saw ${external.join(', ')}`);
});

await test('the landing page prints no NaN or undefined and its tags balance', async () => {
  const t = landing.text;
  assert.ok(!/NaN|undefined/.test(t), 'no NaN or undefined anywhere in the page');
  for (const tag of ['div', 'section', 'table', 'tbody', 'thead', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'h3', 'header', 'footer', 'nav', 'main', 'span', 'form', 'button', 'i', 'em', 'b']) {
    const open = (t.match(new RegExp('<' + tag + '[ >]', 'g')) || []).length;
    const close = (t.match(new RegExp('</' + tag + '>', 'g')) || []).length;
    assert.equal(open, close, `${tag} tags balance`);
  }
});

await test('/index.html is the same landing page, and a bound ASSETS binding is never consulted for /', async () => {
  const viaIndex = await get('/index.html');
  assert.equal(viaIndex.status, 200);
  assert.ok(viaIndex.ct.includes('text/html'));
  assert.ok(viaIndex.text.includes(`<title>${LANDING_TITLE}</title>`));
  assert.ok(viaIndex.text.includes(LANDING_H1));
  let hits = 0;
  const withAssets = {
    DB: fakeD1(),
    ASSETS: { fetch: async () => { hits++; return new Response('<html>static board</html>', { status: 200, headers: { 'content-type': 'text/html' } }); } },
  };
  const res = await worker.fetch(new Request('https://app-runway.example/'), withAssets, ctx);
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(hits, 0, 'ASSETS.fetch was not called for /');
  assert.ok(text.includes(LANDING_H1) && !text.includes('static board'), 'the worker renders the landing page itself');
});

await test('every page linked from the landing page answers 200 (the daily brief: 200, or 503 with only one stored day)', async () => {
  for (const href of PAGE_LINKS) {
    const r = await get(href, { accept: 'text/html' });
    if (href === '/api/daily-brief') {
      assert.ok(r.status === 200 || r.status === 503, `${href} answers 200 or an honest 503, got ${r.status}`);
    } else {
      assert.equal(r.status, 200, `${href} answers 200`);
    }
  }
});

console.log(`\n${passed} page tests passed${process.exitCode ? ' (with failures)' : ''}`);
