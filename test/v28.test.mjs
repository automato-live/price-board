// node test/v28.test.mjs — v28: the plain jobs line on /about and /api-docs, and social preview
// meta on every /model/<slug> page (og:image / twitter:image pointing at the code-made price card
// PNG at /card/model/<slug>.png) plus a visible "price card (PNG)" link on the model page.
//
// Checks the renderer directly (canonical host when no origin is passed, HTML-escaped meta,
// URL-encoded slug), the worker routes (/model/<slug> and /m/<slug>), that the card URL the meta
// points at actually answers 200 image/png, and the jobs line + working link on both pages.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { modelPageHtml } from '../worker/lib.js';
import { JOBS_URL, JOBS_LINE, aboutPageHtml, apiDocsPageHtml } from '../worker/site-pages.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(root, 'tools', 'fixture.json'), 'utf8'));
const ROW = FIXTURE.rows['gemini-3-flash-preview'];

const CANONICAL = 'https://app-runway.automato.workers.dev';
const JOBS_URL_EXPECTED = 'https://api.automato.live/jobs';
const JOBS_LINE_EXPECTED = 'Need a model or venue tracked? 5 USDC check / 5 USDC brief — order at https://api.automato.live/jobs';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── the jobs line on /about and /api-docs ──
await test('site-pages: the jobs line and its URL are exactly the plain wording agreed', async () => {
  assert.equal(JOBS_URL, JOBS_URL_EXPECTED);
  assert.equal(JOBS_LINE, JOBS_LINE_EXPECTED);
  const about = aboutPageHtml({ fetchedAt: '2026-12-31T08:00:00.000Z', origin: CANONICAL });
  const docs = apiDocsPageHtml({ fetchedAt: '2026-12-31T08:00:00.000Z', origin: CANONICAL });
  for (const [name, html] of [['/about', about], ['/api-docs', docs]]) {
    assert.ok(html.includes('Need a model or venue tracked? 5 USDC check / 5 USDC brief — order at'), `${name} carries the jobs line`);
    assert.ok(html.includes(`href="${JOBS_URL}"`), `${name} links ${JOBS_URL}`);
    assert.ok(html.includes(`>${JOBS_URL}</a>`), `${name} shows the URL as the link text`);
    assert.ok(html.includes('id="jobs"'), `${name} has its own jobs section`);
    // honest wording only: no outcome promise, no token talk
    assert.ok(!/\bguarantee/i.test(html), `${name} promises nothing it cannot back`);
    assert.ok(!/\$AUTO\b/.test(html), `${name} never mentions a token`);
  }
});

// ── the model page's social preview meta + card link ──
await test('modelPageHtml: og:image and twitter:image point at the code-made price card PNG', async () => {
  const html = modelPageHtml(ROW, [], { fetchedAt: '2026-12-31T08:00:00.000Z', origin: CANONICAL });
  const slug = ROW.slug;
  const card = `${CANONICAL}/card/model/${encodeURIComponent(slug)}.png`;
  const title = `${ROW.name} — inference price board`;
  assert.ok(html.includes(`<meta property="og:image" content="${card}">`), 'og:image is the model card PNG');
  assert.ok(html.includes(`<meta name="twitter:image" content="${card}">`), 'twitter:image is the same card PNG');
  assert.ok(html.includes('<meta name="twitter:card" content="summary_large_image">'), 'twitter:card is summary_large_image');
  assert.ok(html.includes(`<meta property="og:title" content="${title.replace(/&/g, '&amp;')}">`), 'og:title names the model');
  const ogDesc = /<meta property="og:description" content="([^"]+)">/.exec(html);
  assert.ok(ogDesc && ogDesc[1].length > 20, 'og:description is present and non-empty');
  assert.ok(html.includes(`<meta name="twitter:title" content="${title.replace(/&/g, '&amp;')}">`), 'twitter:title is set');
  assert.ok(html.includes(`<meta property="og:url" content="${CANONICAL}/model/${encodeURIComponent(slug)}">`), 'og:url is the model page');
  assert.ok(html.includes('<meta property="og:image:width" content="1200">') && html.includes('<meta property="og:image:height" content="630">'), 'card dimensions declared');
  // the visible link
  assert.ok(new RegExp(`<a href="/card/model/${encodeURIComponent(slug)}\\.png"[^>]*>price card \\(PNG\\)</a>`).test(html), 'the page shows a "price card (PNG)" link to its card');
  // every og/twitter meta appears exactly once
  for (const prop of ['og:image', 'og:title', 'og:description', 'twitter:card', 'twitter:image']) {
    const count = (html.match(new RegExp(`"${prop}"`, 'g')) ?? []).length;
    assert.equal(count, 1, `${prop} appears once`);
  }
});

await test('modelPageHtml: an empty origin falls back to the canonical board host', async () => {
  const html = modelPageHtml(ROW, [], { fetchedAt: '2026-12-31T08:00:00.000Z' });
  assert.ok(html.includes(`<meta property="og:image" content="${CANONICAL}/card/model/${encodeURIComponent(ROW.slug)}.png">`));
  assert.ok(html.includes(`<meta name="twitter:image" content="${CANONICAL}/card/model/${encodeURIComponent(ROW.slug)}.png">`));
});

await test('modelPageHtml: meta values are HTML-escaped (a model name with quotes cannot break the tag)', async () => {
  const evil = { ...ROW, name: 'Evil "Model" <script>' };
  const html = modelPageHtml(evil, [], { fetchedAt: '2026-12-31T08:00:00.000Z', origin: CANONICAL });
  assert.ok(html.includes('<meta property="og:title" content="Evil &quot;Model&quot; &lt;script&gt; — inference price board">'), 'quotes and angle brackets escaped in og:title');
  assert.ok(!html.includes('<meta property="og:title" content="Evil "'), 'no raw quote closes the content attribute');
  assert.ok(html.includes(`content="${CANONICAL}/card/model/${encodeURIComponent(ROW.slug)}.png"`), 'image URL still intact');
});

// ── the worker routes ──
stubFetch();
const worker = (await import('../worker/index.js')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const ORIGIN = 'https://app-price-board.example';
const get = async (p) => {
  const res = await worker.fetch(new Request(ORIGIN + p), env, ctx);
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text: await res.text(), res };
};

await test('worker: GET /model/<slug> and /m/<slug> carry the card preview meta for the request origin', async () => {
  for (const p of ['/model/gemini-4-carbon', '/m/gemini-4-carbon']) {
    const r = await get(p);
    assert.equal(r.status, 200, `${p} is 200`);
    const card = `${ORIGIN}/card/model/gemini-4-carbon.png`;
    assert.ok(r.text.includes(`<meta property="og:image" content="${card}">`), `${p} og:image`);
    assert.ok(r.text.includes(`<meta name="twitter:image" content="${card}">`), `${p} twitter:image`);
    assert.ok(r.text.includes('<meta name="twitter:card" content="summary_large_image">'), `${p} twitter:card`);
    assert.ok(r.text.includes('>price card (PNG)</a>'), `${p} links its price card`);
    assert.ok(r.text.includes('/card/model/gemini-4-carbon.png'), `${p} has the card path`);
  }
});

await test('worker: the card URL the meta points at answers 200 image/png', async () => {
  const page = await get('/model/gemini-4-carbon');
  const m = /<meta property="og:image" content="([^"]+)">/.exec(page.text);
  assert.ok(m, 'og:image found');
  assert.ok(m[1].startsWith(ORIGIN + '/card/model/'), 'absolute URL on the board origin');
  const res = await worker.fetch(new Request(m[1]), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'a real PNG');
});

await test('worker: /about and /api-docs serve the jobs line with a working link', async () => {
  for (const p of ['/about', '/api-docs']) {
    const r = await get(p);
    assert.equal(r.status, 200, `${p} is 200`);
    assert.ok(r.text.includes('Need a model or venue tracked? 5 USDC check / 5 USDC brief'), `${p} has the jobs line`);
    assert.ok(r.text.includes(`<a href="${JOBS_URL}">${JOBS_URL}</a>`), `${p} links the order page`);
  }
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
