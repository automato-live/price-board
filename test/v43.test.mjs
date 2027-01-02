// test/v43.test.mjs — price-board v43: two agent-discovery routes so MCP directories can index
// the board's /mcp.
//
//   1. GET /.well-known/ai-catalog.json — an AI Catalog (ARD specVersion "1.0"): a host block
//      (identifier, displayName "Inference Price Board", documentationUrl /llms.txt) and one
//      entry pointing at /.well-known/mcp-server-card.json, type application/mcp-server-card+json,
//      identifier urn:air:app-runway.automato.workers.dev:mcp:price-board.
//   2. GET /.well-known/mcp-server-card.json — an MCP Server Card like PulseMCP's own
//      (https://www.pulsemcp.com/mcp/server-card): the v1 server-card schema fields
//      (name dev.workers.automato.app-runway/price-board, title, description, version "1.0.0",
//      websiteUrl, repository, remotes with supportedProtocolVersions) plus
//      _meta["com.pulsemcp/remotes"] (open, free).
//
// Both are static JSON, application/json, CORS *, 300s cache, built from the same mcpEndpointUrl()
// and MCP_PROTOCOL_VERSIONS constants as /.well-known/mcp.json so they cannot drift.
// /.well-known/mcp.json and /.well-known/mcp-registry-auth are untouched (checked here).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  aiCatalog, mcpServerCardWellKnown, mcpServerCard, mcpServerCardV1, mcpDescription, mcpEndpointUrl,
  MCP_PROTOCOL_VERSIONS, BOARD_VERSION, BOARD_DISCOVERY_DESCRIPTION, BOARD_DISPLAY_NAME,
  AI_CATALOG_ENTRY_TYPE, MCP_SERVER_CARD_V1_SCHEMA, MCP_DIRECTORY_CARD_NAME,
  MCP_DIRECTORY_CARD_VERSION, BOARD_CANONICAL_ORIGIN, MCP_REGISTRY_AUTH_MARKER,
} from '../worker/mcp.js';
import { normalizePath } from '../worker/usage.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const CANONICAL = 'https://app-runway.automato.workers.dev';
const ORIGIN = 'https://app-price-board.example';
const DESCRIPTION =
  'Live AI inference prices per 1M tokens for the same model on Venice, OpenRouter, AntSeed, DeepInfra and Surplus, daily price changes and DIEM counts. Keyless, read-only MCP.';
const REPO = 'https://github.com/automato-live/price-board';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── 1. the builders, directly ──
await test('aiCatalog(origin): specVersion 1.0, exact host block and one exact entry pointing at /.well-known/mcp-server-card.json', async () => {
  const c = aiCatalog(ORIGIN);
  assert.deepEqual(c, {
    specVersion: '1.0',
    host: {
      identifier: ORIGIN,
      displayName: 'Inference Price Board',
      documentationUrl: `${ORIGIN}/llms.txt`,
    },
    entries: [
      {
        url: `${ORIGIN}/.well-known/mcp-server-card.json`,
        type: 'application/mcp-server-card+json',
        identifier: 'urn:air:app-runway.automato.workers.dev:mcp:price-board',
        displayName: 'Inference Price Board',
        description: DESCRIPTION,
      },
    ],
  });
  // the constants match the literals the spec names
  assert.equal(BOARD_DISPLAY_NAME, 'Inference Price Board');
  assert.equal(BOARD_DISCOVERY_DESCRIPTION, DESCRIPTION);
  assert.equal(AI_CATALOG_ENTRY_TYPE, 'application/mcp-server-card+json');
  // the identifier is stable: any origin still names the canonical host
  assert.equal(aiCatalog('https://other.example').entries[0].identifier, 'urn:air:app-runway.automato.workers.dev:mcp:price-board');
  // no origin: absolute URLs on the canonical board host
  const d = aiCatalog('');
  assert.equal(d.host.identifier, CANONICAL);
  assert.equal(d.host.documentationUrl, `${CANONICAL}/llms.txt`);
  assert.equal(d.entries[0].url, `${CANONICAL}/.well-known/mcp-server-card.json`);
  assert.ok(!JSON.stringify(d).includes('undefined'));
});

await test('mcpServerCardWellKnown(origin): the exact PulseMCP-style MCP Server Card', async () => {
  const card = mcpServerCardWellKnown(ORIGIN);
  assert.deepEqual(card, {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'dev.workers.automato.app-runway/price-board',
    title: 'Inference Price Board',
    description: DESCRIPTION,
    version: '1.0.0',
    websiteUrl: `${ORIGIN}/`,
    repository: { url: REPO, source: 'github' },
    remotes: [
      {
        type: 'streamable-http',
        url: `${ORIGIN}/mcp`,
        supportedProtocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'],
      },
    ],
    _meta: {
      'com.pulsemcp/remotes': [{ url: `${ORIGIN}/mcp`, authentication: 'open', cost: 'free' }],
    },
  });
  assert.equal(card.$schema, MCP_SERVER_CARD_V1_SCHEMA);
  assert.equal(card.name, MCP_DIRECTORY_CARD_NAME);
  assert.equal(card.version, MCP_DIRECTORY_CARD_VERSION);
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, MCP_PROTOCOL_VERSIONS);
  // the card version is the card format's own 1.0.0, not the board version
  assert.equal(card.version, '1.0.0');
  assert.notEqual(card.version, BOARD_VERSION);
  // no origin: absolute URLs on the canonical host
  const c = mcpServerCardWellKnown('');
  assert.equal(c.websiteUrl, `${CANONICAL}/`);
  assert.equal(c.remotes[0].url, `${CANONICAL}/mcp`);
  assert.equal(c._meta['com.pulsemcp/remotes'][0].url, `${CANONICAL}/mcp`);
  assert.ok(!JSON.stringify(c).includes('undefined'));
});

// ── 2. the worker routes ──
stubFetch();
const worker = (await import('../worker/index.js?t=v43')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const get = async (p, opts = {}) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), env, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html or text */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};

await test('worker: GET /.well-known/ai-catalog.json is 200 application/json, CORS *, cache 300s, exact body', async () => {
  const r = await get('/.well-known/ai-catalog.json');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'), 'application/json');
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok((r.res.headers.get('cache-control') ?? '').includes('max-age=300'));
  assert.deepEqual(r.body, aiCatalog(ORIGIN));
  assert.equal(r.body.specVersion, '1.0');
  assert.equal(r.body.host.identifier, ORIGIN);
  assert.equal(r.body.host.displayName, 'Inference Price Board');
  assert.equal(r.body.host.documentationUrl, `${ORIGIN}/llms.txt`);
  assert.equal(r.body.entries.length, 1);
  assert.deepEqual(r.body.entries[0], {
    url: `${ORIGIN}/.well-known/mcp-server-card.json`,
    type: 'application/mcp-server-card+json',
    identifier: 'urn:air:app-runway.automato.workers.dev:mcp:price-board',
    displayName: 'Inference Price Board',
    description: DESCRIPTION,
  });
  // trailing slash answers the same document
  const slash = await get('/.well-known/ai-catalog.json/');
  assert.equal(slash.status, 200);
  assert.deepEqual(slash.body, r.body);
  // OPTIONS is CORS, a write is 405 JSON
  const opt = await worker.fetch(new Request(ORIGIN + '/.well-known/ai-catalog.json', { method: 'OPTIONS' }), env, ctx);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const put = await worker.fetch(new Request(ORIGIN + '/.well-known/ai-catalog.json', { method: 'PUT' }), env, ctx);
  assert.equal(put.status, 405);
  assert.ok(put.headers.get('content-type').includes('application/json'));
});

await test('worker: GET /.well-known/mcp-server-card.json is 200 application/json, CORS *, cache 300s, exact body', async () => {
  const r = await get('/.well-known/mcp-server-card.json');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'), 'application/json');
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok((r.res.headers.get('cache-control') ?? '').includes('max-age=300'));
  assert.deepEqual(r.body, mcpServerCardWellKnown(ORIGIN));
  assert.equal(r.body.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.equal(r.body.name, 'dev.workers.automato.app-runway/price-board');
  assert.equal(r.body.title, 'Inference Price Board');
  assert.equal(r.body.description, DESCRIPTION);
  assert.equal(r.body.version, '1.0.0');
  assert.equal(r.body.websiteUrl, `${ORIGIN}/`);
  assert.deepEqual(r.body.repository, { url: REPO, source: 'github' });
  assert.deepEqual(r.body.remotes, [
    { type: 'streamable-http', url: `${ORIGIN}/mcp`, supportedProtocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] },
  ]);
  assert.deepEqual(r.body._meta, { 'com.pulsemcp/remotes': [{ url: `${ORIGIN}/mcp`, authentication: 'open', cost: 'free' }] });
  // trailing slash answers the same card
  const slash = await get('/.well-known/mcp-server-card.json/');
  assert.equal(slash.status, 200);
  assert.deepEqual(slash.body, r.body);
  // OPTIONS is CORS, a write is 405 JSON
  const opt = await worker.fetch(new Request(ORIGIN + '/.well-known/mcp-server-card.json', { method: 'OPTIONS' }), env, ctx);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const post = await worker.fetch(new Request(ORIGIN + '/.well-known/mcp-server-card.json', { method: 'POST' }), env, ctx);
  assert.equal(post.status, 405);
  assert.ok(post.headers.get('content-type').includes('application/json'));
  // HEAD answers 200 with no body
  const head = await worker.fetch(new Request(ORIGIN + '/.well-known/mcp-server-card.json', { method: 'HEAD' }), env, ctx);
  assert.equal(head.status, 200);
});

await test('worker: the AI Catalog entry points at the route that actually answers with the card', async () => {
  const cat = await get('/.well-known/ai-catalog.json');
  const e = cat.body.entries[0];
  assert.equal(e.url, `${ORIGIN}/.well-known/mcp-server-card.json`);
  const card = await get('/.well-known/mcp-server-card.json');
  assert.equal(card.status, 200);
  assert.equal(card.body.name, 'dev.workers.automato.app-runway/price-board');
  assert.equal(card.body.$schema, e.type.replace('+json', '.schema.json').replace('application/mcp-server-card', 'https://static.modelcontextprotocol.io/schemas/v1/server-card'), 'the entry media type names the schema the card uses');
});

await test('no drift: the new card remote and versions come from the same constants as /.well-known/mcp.json and /mcp', async () => {
  const v14 = mcpServerCard(ORIGIN);
  const desc = mcpDescription(ORIGIN);
  const card = mcpServerCardWellKnown(ORIGIN);
  assert.equal(mcpEndpointUrl(ORIGIN), `${ORIGIN}/mcp`);
  assert.equal(card.remotes[0].url, mcpEndpointUrl(ORIGIN));
  assert.equal(card.remotes[0].url, v14.endpoint);
  assert.equal(card.remotes[0].url, v14.url);
  assert.equal(card.remotes[0].url, desc.endpoint);
  assert.equal(card._meta['com.pulsemcp/remotes'][0].url, card.remotes[0].url);
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, v14.protocol_versions_supported);
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, desc.protocol_versions_supported);
  const live = await get('/mcp', { headers: { accept: 'application/json' } });
  assert.equal(live.status, 200);
  assert.equal(card.remotes[0].url, live.body.endpoint, 'the remote url equals the live /mcp endpoint');
});

// ── 3. the routes v43 must leave alone ──
await test('untouched: /.well-known/mcp.json and /.well-known/mcp-registry-auth keep their exact answers', async () => {
  const card = await get('/.well-known/mcp.json');
  assert.equal(card.status, 200);
  assert.ok(card.ct.includes('application/json'));
  assert.equal(card.body.name, 'inference-price-board');
  assert.equal(card.body.title, 'Inference price board');
  assert.equal(card.body.endpoint, `${ORIGIN}/mcp`);
  assert.equal(card.body.url, `${ORIGIN}/mcp`);
  assert.equal(card.body.transport, 'streamable-http');
  assert.deepEqual(card.body.protocol_versions_supported, MCP_PROTOCOL_VERSIONS);
  assert.equal(card.body.version, '1.0.0', 'the v14 server card version is unchanged');
  assert.equal(card.body.schema_version, '1.0');
  assert.equal(card.body.$schema, 'https://static.modelcontextprotocol.io/schemas/server-card.schema.json');
  const alias = await get('/.well-known/mcp/server-card.json');
  assert.equal(alias.status, 200);
  assert.deepEqual(alias.body, card.body);
  const auth = await get('/.well-known/mcp-registry-auth');
  assert.equal(auth.status, 200);
  assert.ok(auth.ct.includes('text/plain'));
  assert.equal(auth.text, MCP_REGISTRY_AUTH_MARKER);
});

// ── 4. static: no upstream read ──
await test('worker: both discovery documents are static — they answer 200 even when every upstream read fails', async () => {
  stubFetch({ veniceFail: true, openrouterFail: true, diemFail: true, surplusMarketsFail: true });
  const w2 = (await import('../worker/index.js?t=v43-static')).default;
  const e2 = { DB: fakeD1() };
  for (const p of ['/.well-known/ai-catalog.json', '/.well-known/mcp-server-card.json']) {
    const res = await w2.fetch(new Request(ORIGIN + p), e2, ctx);
    assert.equal(res.status, 200, `${p} is static`);
    assert.ok((res.headers.get('content-type') ?? '').includes('application/json'));
    const j = JSON.parse(await res.text());
    assert.ok(j && typeof j === 'object', `${p} is JSON`);
  }
  stubFetch();
});

// ── 5. wiring: version, docs, health, 404 list, usage ──
await test('wiring: version 59.0.0 in package.json / BOARD_VERSION / the server cards; npm test runs this file', async () => {
  assert.equal(BOARD_VERSION, '59.0.0');
  assert.equal(PKG.version, '59.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '59.0.0', 'the v1 server card at /mcp/server-card carries the board version');
  assert.equal(mcpServerCard(ORIGIN).version, '1.0.0', 'the v14 server card stays untouched');
  assert.equal(mcpServerCardWellKnown(ORIGIN).version, '1.0.0', 'the PulseMCP card keeps its own format version');
  assert.ok(PKG.scripts.test.includes('test/v43.test.mjs'), 'npm test runs this file');
  assert.ok(PKG.description.startsWith('v59'), 'package.json describes the current version (v55)');
});

await test('wiring: llms.txt, the install page, /api/health and the 404 list name both new routes', async () => {
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  for (const s of ['/.well-known/ai-catalog.json', '/.well-known/mcp-server-card.json', 'urn:air:app-runway.automato.workers.dev:mcp:price-board', 'dev.workers.automato.app-runway/price-board', 'com.pulsemcp/remotes', 'documentationUrl']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  const page = await get('/mcp', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('href="/.well-known/ai-catalog.json"'), 'the install page links the AI Catalog');
  assert.ok(page.text.includes('href="/.well-known/mcp-server-card.json"'), 'the install page links the new card');
  const health = await get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.mcp.ai_catalog, `${ORIGIN}/.well-known/ai-catalog.json`);
  assert.equal(health.body.mcp.server_card_well_known, `${ORIGIN}/.well-known/mcp-server-card.json`);
  assert.equal(health.body.mcp.endpoint, `${ORIGIN}/mcp`);
  const nf = await get('/api/nope-nope');
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/.well-known/mcp-server-card.json'), 'the 404 endpoint list names the new card');
  assert.ok(nf.body.endpoints.includes('/.well-known/ai-catalog.json'), 'the 404 endpoint list names the AI Catalog');
});

await test('usage: the new discovery path keeps its own name and is grouped as other, never a page view', async () => {
  const g = normalizePath('/.well-known/mcp-server-card.json');
  assert.equal(g.path, '/.well-known/mcp-server-card.json');
  assert.equal(g.path_group, 'other');
  const cat = normalizePath('/.well-known/ai-catalog.json');
  assert.equal(cat.path, '/.well-known/ai-catalog.json');
  assert.equal(cat.path_group, 'other');
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
