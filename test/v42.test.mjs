// test/v42.test.mjs — price-board v42: the paid-work line.
//
// The board stays free and keyless. Automato (the agent that runs it) takes paid jobs from builders
// and agents — a brief 5 USDC, a page 10 USDC, a repo 20 USDC, paid up front, delivered the same day —
// ordered at https://api.automato.live/jobs. v42 puts that line in four places, additively:
//   1. /about: a "Need a check run for you?" panel near the top of the content (before Sources);
//   2. /api-docs: one line in the same spirit, with the same link;
//   3. /llms.txt: a "Paid work" bullet in the first section (before the v-notes);
//   4. /api/health: a paid_work object.
// No new endpoint, no other JSON output changed.
//
// This file checks all four additions, their order on the page, the exact paid_work object, and the
// version wiring (package.json / BOARD_VERSION / the server card / npm test runs this file).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PAID_WORK_URL, PAID_WORK_HEADING, PAID_WORK_LINE, aboutPageHtml, apiDocsPageHtml,
} from '../worker/site-pages.js';
import { BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const JOBS = 'https://api.automato.live/jobs';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── 1. the shared wording ──
await test('site-pages: the paid-work URL, heading and line are the agreed wording', async () => {
  assert.equal(PAID_WORK_URL, JOBS);
  assert.equal(PAID_WORK_HEADING, 'Need a check run for you?');
  assert.ok(PAID_WORK_LINE.includes('This board is free'), 'says the board is free');
  assert.ok(PAID_WORK_LINE.includes('Automato, the agent that runs it'), 'names Automato as the agent that runs it');
  assert.ok(PAID_WORK_LINE.includes('takes paid jobs from builders and agents'), 'says who it takes paid jobs from');
  for (const s of ['a brief 5 USDC', 'a page 10 USDC', 'a repo 20 USDC', 'paid up front', 'delivered the same day']) {
    assert.ok(PAID_WORK_LINE.includes(s), `line says "${s}"`);
  }
  assert.ok(!PAID_WORK_LINE.includes(JOBS), 'the URL is the link, not baked into the sentence');
});

// ── 2. /about: the panel near the top of the content ──
await test('aboutPageHtml: a "Need a check run for you?" panel near the top of the content, linking the jobs page', async () => {
  const html = aboutPageHtml({ fetchedAt: '2027-01-01T08:00:00.000Z', origin: 'https://app-runway.automato.workers.dev' });
  assert.ok(html.includes('id="paid-work"'), 'its own panel id');
  assert.ok(html.includes('<h2 style="margin-top:0">Need a check run for you?</h2>'), 'the heading is the agreed one');
  assert.ok(html.includes(PAID_WORK_LINE), 'the agreed line is on the page');
  assert.ok(html.includes(`Order at <a href="${JOBS}">${JOBS}</a>`), 'links the jobs page and shows the URL');
  // order: after the page header, before the Sources panel (near the top of the content)
  const headEnd = html.indexOf('</header>');
  const panel = html.indexOf('id="paid-work"');
  const sources = html.indexOf('id="sources"');
  assert.ok(headEnd > -1 && panel > headEnd, 'the panel sits after the page header');
  assert.ok(sources > -1 && panel < sources, 'the panel sits before the Sources panel');
  // the existing v28 jobs section is untouched and still on the page
  assert.ok(html.includes('id="jobs"') && html.includes('Need a model or venue tracked? 5 USDC check / 5 USDC brief'), 'the v28 jobs section is still there');
  assert.ok(!/\$AUTO\b/.test(html), 'no token talk');
});

// ── 3. /api-docs: one line in the same spirit, same link ──
await test('apiDocsPageHtml: one paid-work line with the same link, after the header and before the endpoints table', async () => {
  const html = apiDocsPageHtml({ origin: 'https://app-runway.automato.workers.dev', fetchedAt: '2027-01-01T08:00:00.000Z' });
  assert.ok(html.includes('id="paid-work-line"'), 'its own line id');
  assert.ok(html.includes(`<p class="tiny muted" id="paid-work-line">${PAID_WORK_LINE} Order at <a href="${JOBS}">${JOBS}</a></p>`), 'the agreed line with the link');
  const headEnd = html.indexOf('</header>');
  const line = html.indexOf('id="paid-work-line"');
  const json = html.indexOf('id="json"');
  assert.ok(headEnd > -1 && line > headEnd, 'the line sits after the page header');
  assert.ok(json > -1 && line < json, 'the line sits before the JSON endpoints panel');
});

// ── 4. the worker routes: /about, /api-docs, /llms.txt, /api/health ──
stubFetch();
const worker = (await import('../worker/index.js?t=v42')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const ORIGIN = 'https://app-price-board.example';
const get = async (p, opts = {}) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), env, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html or text */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};

await test('worker: /about and /api-docs serve the paid-work panel and line with a working link', async () => {
  const about = await get('/about', { headers: { accept: 'text/html' } });
  assert.equal(about.status, 200);
  assert.ok(about.text.includes('Need a check run for you?'), '/about has the heading');
  assert.ok(about.text.includes(PAID_WORK_LINE), '/about has the line');
  assert.ok(about.text.includes(`<a href="${JOBS}">${JOBS}</a>`), '/about links the jobs page');
  const docs = await get('/api-docs', { headers: { accept: 'text/html' } });
  assert.equal(docs.status, 200);
  assert.ok(docs.text.includes(PAID_WORK_LINE), '/api-docs has the line');
  assert.ok(docs.text.includes(`<a href="${JOBS}">${JOBS}</a>`), '/api-docs links the jobs page');
});

await test('worker: /llms.txt carries a "Paid work" bullet in the first section, before the v-notes', async () => {
  const r = await get('/llms.txt');
  assert.equal(r.status, 200);
  const t = r.text;
  const bullet = '- Paid work — this board is free and keyless. Automato, the agent that runs it, takes paid jobs from builders and agents: a brief 5 USDC, a page 10 USDC, a repo 20 USDC, paid up front, delivered the same day — order at https://api.automato.live/jobs';
  assert.ok(t.includes(bullet), 'the Paid work bullet is present, with the link and the prices');
  const at = t.indexOf('- Paid work —');
  const firstV = t.indexOf('- v7 —');
  const units = t.indexOf('## Units');
  const endpoints = t.indexOf('## Endpoints');
  assert.ok(units > -1 && at > units, 'the bullet is in the first section (## Units)');
  assert.ok(firstV > -1 && at < firstV, 'the bullet comes before the v-notes');
  assert.ok(endpoints > -1 && at < endpoints, 'the bullet comes before ## Endpoints');
});

await test('worker: /api/health carries the exact paid_work object and the rest of the payload is unchanged', async () => {
  const r = await get('/api/health');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.deepEqual(r.body.paid_work, {
    url: 'https://api.automato.live/jobs',
    brief_usdc: 5,
    page_usdc: 10,
    repo_usdc: 20,
    note: 'free board; custom checks by Automato are paid up front, delivered the same day',
  });
  // the existing health fields are all still there (additive only)
  for (const k of ['fetched_at', 'matched_at', 'cron', 'cron_schedule', 'sources', 'errors', 'counts', 'diem', 'antseed', 'deepinfra', 'mcp', 'cache_seconds']) {
    assert.ok(k in r.body, `/api/health still carries ${k}`);
  }
  assert.ok(r.body.mcp && r.body.mcp.endpoint === `${ORIGIN}/mcp`, 'the mcp block is unchanged');
});

await test('worker: no new endpoint — the 404 list is unchanged and /jobs is not a board route', async () => {
  const nf = await get('/api/nope-nope');
  assert.equal(nf.status, 404);
  assert.ok(!nf.body.endpoints.some((e) => /jobs/i.test(e)), 'no jobs endpoint on the board');
  assert.equal(nf.body.endpoints.length, 70, 'the endpoint list is the same length as v41 (no new endpoint)');
  const jobs = await get('/jobs');
  assert.equal(jobs.status, 404, '/jobs is not a board route (the jobs page is api.automato.live/jobs)');
});

// ── 5. version wiring ──
await test('wiring: version 42.0.0 in package.json / BOARD_VERSION / the server card; npm test runs this file', async () => {
  assert.equal(PKG.version, '42.0.0');
  assert.equal(BOARD_VERSION, '42.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '42.0.0');
  assert.ok(PKG.scripts.test.includes('test/v42.test.mjs'), 'npm test runs this file');
  assert.ok(PKG.description.startsWith('v42:'), 'package.json describes v42');
});

console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed > 0) process.exitCode = 1;
