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
import crypto from 'node:crypto';
import { BOARD_VERSION, mcpServerCardV1, MCP_REGISTRY_HTTP_PUBKEY, MCP_REGISTRY_AUTH_MARKER } from '../worker/mcp.js';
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
  assert.equal(nf.body.endpoints.length, 77, 'v46 added /api/cleared and /api/antseed-cleared, v52 added /api/premium and /premium, v53 added /.well-known/mcp-registry-auth and /api/registry/status (/.well-known/mcp-server-card.json)');
  const jobs = await get('/jobs');
  assert.equal(jobs.status, 404, '/jobs is not a board route (the jobs page is api.automato.live/jobs)');
});

// ── 5. version wiring ──
await test('wiring: version 57.0.0 in package.json / BOARD_VERSION / the server card; npm test runs this file', async () => {
  assert.equal(PKG.version, '57.0.0');
  assert.equal(BOARD_VERSION, '57.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '57.0.0');
  assert.ok(PKG.scripts.test.includes('test/v42.test.mjs'), 'npm test runs this file');
  assert.ok(PKG.description.startsWith('v57'), 'package.json describes the current version (v55)');
});

// ── 6. official MCP Registry domain-verification marker (GET /.well-known/mcp-registry-auth) ──
await test('worker: GET /.well-known/mcp-registry-auth is 200 text/plain with the exact marker line', async () => {
  const r = await get('/.well-known/mcp-registry-auth');
  assert.equal(r.status, 200);
  assert.equal(r.ct, 'text/plain; charset=utf-8');
  const expected = 'v=MCPv1; k=ed25519; p=' + MCP_REGISTRY_HTTP_PUBKEY + '\n';
  assert.equal(r.text, expected, 'exact marker line with one trailing newline');
  assert.equal(r.text, MCP_REGISTRY_AUTH_MARKER);
  const key = Buffer.from(MCP_REGISTRY_HTTP_PUBKEY, 'base64');
  assert.equal(key.length, 32, 'raw 32-byte Ed25519 public key');
  assert.equal(key.toString('base64'), MCP_REGISTRY_HTTP_PUBKEY, 'canonical base64');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(pub.asymmetricKeyType, 'ed25519');
  const slash = await get('/.well-known/mcp-registry-auth/');
  assert.equal(slash.status, 200);
  assert.equal(slash.text, expected);
  const opt = await worker.fetch(new Request(ORIGIN + '/.well-known/mcp-registry-auth', { method: 'OPTIONS' }), env, ctx);
  assert.equal(opt.status, 204);
  const post = await worker.fetch(new Request(ORIGIN + '/.well-known/mcp-registry-auth', { method: 'POST' }), env, ctx);
  assert.equal(post.status, 405);
});

await test('worker: /mcp still answers initialize after the marker route', async () => {
  const res = await worker.fetch(new Request(ORIGIN + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'v42-test', version: '1.0.0' } } }),
  }), env, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, 1);
  assert.ok(body.result && typeof body.result.protocolVersion === 'string', 'initialize returns protocolVersion');
  assert.equal(body.result.serverInfo.name, 'inference-price-board');
  assert.ok(body.result.capabilities && body.result.capabilities.tools, 'tools capability');
});

console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed > 0) process.exitCode = 1;
