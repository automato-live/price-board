// node test/v29.test.mjs — v29: directory discovery for the board's MCP server.
//
// Two static GET routes built from the same constants as /.well-known/mcp.json:
//   GET /.well-known/ai-catalog.json — the AI Catalog (PulseMCP-style directory format): a host
//       block plus one entry pointing at /.well-known/mcp-server-card.json (v43), type
//       application/mcp-server-card+json
//   GET /mcp/server-card — the MCP v1 server card (static.modelcontextprotocol.io/schemas/v1/
//       server-card.schema.json shape), its remote url = the /mcp endpoint and its
//       supportedProtocolVersions = the same list /.well-known/mcp.json advertises
//   (v43 changed the AI Catalog's host displayName/documentationUrl, entry url and identifier;
//    the v43 fields themselves are covered by test/v43.test.mjs)
//
// Checks the builders directly (canonical host fallback, no drift between the documents), the
// worker routes (200 JSON, CORS, OPTIONS, 405 on a write), that the install page and llms.txt link
// both paths, the 404 endpoint list, /api/health, the usage grouping and that the card is static.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  aiCatalog, mcpServerCardV1, mcpServerCard, mcpDescription, mcpEndpointUrl,
  MCP_PROTOCOL_VERSIONS, MCP_PROTOCOL_VERSION, BOARD_VERSION, BOARD_CATALOG_DESCRIPTION, BOARD_DISCOVERY_DESCRIPTION,
  AI_CATALOG_ENTRY_TYPE, MCP_SERVER_CARD_V1_SCHEMA, MCP_CARD_NAME, BOARD_CANONICAL_ORIGIN,
} from '../worker/mcp.js';
import { normalizePath } from '../worker/usage.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const CANONICAL = 'https://app-runway.automato.workers.dev';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── the builders ──
await test('aiCatalog: specVersion 1.0, host block and one mcp-server-card entry on the request origin', async () => {
  const origin = 'https://app-price-board.example';
  const c = aiCatalog(origin);
  assert.equal(c.specVersion, '1.0');
  assert.deepEqual(c.host, {
    identifier: origin,
    displayName: 'Inference Price Board',
    documentationUrl: `${origin}/llms.txt`,
  });
  assert.ok(Array.isArray(c.entries) && c.entries.length === 1, 'one entry');
  const e = c.entries[0];
  assert.deepEqual(Object.keys(e).sort(), ['description', 'displayName', 'identifier', 'type', 'url']);
  assert.equal(e.url, `${origin}/.well-known/mcp-server-card.json`);
  assert.equal(e.type, 'application/mcp-server-card+json');
  assert.equal(e.type, AI_CATALOG_ENTRY_TYPE);
  assert.equal(e.identifier, 'urn:air:app-runway.automato.workers.dev:mcp:price-board');
  assert.equal(e.displayName, 'Inference Price Board');
  assert.equal(e.description, BOARD_DISCOVERY_DESCRIPTION);
  assert.ok(e.description.includes('Venice') && e.description.includes('OpenRouter') && e.description.includes('AntSeed') && e.description.includes('DeepInfra') && e.description.includes('Surplus'), 'names all five venues');
  assert.ok(e.description.includes('Keyless') && e.description.includes('read-only'));
  // the identifier is stable: a different origin still names the canonical host
  assert.equal(aiCatalog('https://other.example').entries[0].identifier, e.identifier);
  // no origin: the canonical board host, never a relative URL
  const d = aiCatalog('');
  assert.equal(d.host.identifier, BOARD_CANONICAL_ORIGIN);
  assert.equal(d.entries[0].url, `${CANONICAL}/.well-known/mcp-server-card.json`);
  assert.ok(!JSON.stringify(d).includes('undefined'));
});

await test('mcpServerCardV1: the MCP v1 server card shape, version = board version = package.json', async () => {
  const origin = 'https://app-price-board.example';
  const card = mcpServerCardV1(origin);
  assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.equal(card.$schema, MCP_SERVER_CARD_V1_SCHEMA);
  assert.equal(card.name, 'live.automato/price-board');
  assert.equal(card.name, MCP_CARD_NAME);
  assert.equal(card.title, 'Inference Price Board');
  assert.equal(card.description, BOARD_CATALOG_DESCRIPTION);
  assert.equal(card.version, BOARD_VERSION);
  assert.equal(card.version, PKG.version, 'card version is the board version in package.json');
  assert.equal(card.version, '53.0.0');
  assert.equal(card.websiteUrl, `${origin}/`);
  assert.ok(Array.isArray(card.remotes) && card.remotes.length === 1, 'one remote');
  assert.deepEqual(card.remotes[0], {
    type: 'streamable-http',
    url: `${origin}/mcp`,
    supportedProtocolVersions: MCP_PROTOCOL_VERSIONS,
  });
  assert.ok(!JSON.stringify(card).includes('undefined'));
  // no origin: absolute URLs on the canonical host
  const c = mcpServerCardV1('');
  assert.equal(c.websiteUrl, `${CANONICAL}/`);
  assert.equal(c.remotes[0].url, `${CANONICAL}/mcp`);
});

await test('no drift: the card remote url and protocol versions come from the same constants as /.well-known/mcp.json', async () => {
  const origin = 'https://app-price-board.example';
  const v14 = mcpServerCard(origin);
  const desc = mcpDescription(origin);
  const card = mcpServerCardV1(origin);
  const catalog = aiCatalog(origin);
  // one endpoint builder feeds every document
  assert.equal(mcpEndpointUrl(origin), `${origin}/mcp`);
  assert.equal(card.remotes[0].url, mcpEndpointUrl(origin));
  assert.equal(card.remotes[0].url, v14.endpoint);
  assert.equal(card.remotes[0].url, v14.url);
  assert.equal(card.remotes[0].url, desc.endpoint);
  assert.ok(desc.examples.curl.includes(`POST ${card.remotes[0].url} `), 'the curl example posts to the same URL');
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, v14.protocol_versions_supported);
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, desc.protocol_versions_supported);
  assert.deepEqual(card.remotes[0].supportedProtocolVersions, MCP_PROTOCOL_VERSIONS);
  assert.ok(card.remotes[0].supportedProtocolVersions.includes(MCP_PROTOCOL_VERSION), 'the default protocol version is listed');
  assert.equal(v14.install, `${origin}/mcp`);
  assert.equal(catalog.host.documentationUrl, `${origin}/llms.txt`, 'the catalog documents the machine-readable docs');
});

// ── the worker routes ──
stubFetch();
const worker = (await import('../worker/index.js')).default;
const env = { DB: fakeD1() };
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const ORIGIN = 'https://app-price-board.example';
const get = async (p, opts = {}) => {
  const res = await worker.fetch(new Request(ORIGIN + p, opts), env, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', text, body, res };
};

await test('worker: GET /.well-known/ai-catalog.json is 200 JSON with the catalog shape and CORS', async () => {
  const r = await get('/.well-known/ai-catalog.json');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'), 'application/json');
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok((r.res.headers.get('cache-control') ?? '').includes('max-age=300'));
  assert.equal(r.body.specVersion, '1.0');
  assert.equal(r.body.host.identifier, ORIGIN);
  assert.equal(r.body.host.displayName, 'Inference Price Board');
  assert.equal(r.body.host.documentationUrl, `${ORIGIN}/llms.txt`);
  assert.equal(r.body.entries.length, 1);
  const e = r.body.entries[0];
  assert.equal(e.url, `${ORIGIN}/.well-known/mcp-server-card.json`);
  assert.equal(e.type, 'application/mcp-server-card+json', 'the entry type is the MCP server card media type');
  assert.equal(e.identifier, 'urn:air:app-runway.automato.workers.dev:mcp:price-board');
  assert.equal(e.displayName, 'Inference Price Board');
  assert.ok(e.description.length > 60);
  // a trailing slash answers the same document
  const slash = await get('/.well-known/ai-catalog.json/');
  assert.equal(slash.status, 200);
  assert.deepEqual(slash.body, r.body);
  // OPTIONS is CORS, a write is 405
  const opt = await worker.fetch(new Request(ORIGIN + '/.well-known/ai-catalog.json', { method: 'OPTIONS' }), env, ctx);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const put = await worker.fetch(new Request(ORIGIN + '/.well-known/ai-catalog.json', { method: 'PUT' }), env, ctx);
  assert.equal(put.status, 405);
  assert.ok(put.headers.get('content-type').includes('application/json'));
});

await test('worker: GET /mcp/server-card is 200 JSON with the v1 server card, CORS, and its remote is the live /mcp endpoint', async () => {
  const r = await get('/mcp/server-card');
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'), 'application/json');
  assert.equal(r.res.headers.get('access-control-allow-origin'), '*');
  assert.ok((r.res.headers.get('cache-control') ?? '').includes('max-age=300'));
  const c = r.body;
  assert.equal(c.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
  assert.equal(c.name, 'live.automato/price-board');
  assert.equal(c.title, 'Inference Price Board');
  assert.equal(c.description, BOARD_CATALOG_DESCRIPTION);
  assert.equal(c.version, BOARD_VERSION);
  assert.equal(c.websiteUrl, `${ORIGIN}/`);
  assert.equal(c.remotes.length, 1);
  assert.equal(c.remotes[0].type, 'streamable-http');
  assert.equal(c.remotes[0].url, `${ORIGIN}/mcp`);
  assert.deepEqual(c.remotes[0].supportedProtocolVersions, MCP_PROTOCOL_VERSIONS);
  // the remote url equals the live /mcp endpoint the worker actually answers on
  const desc = await get('/mcp', { headers: { accept: 'application/json' } });
  assert.equal(desc.status, 200);
  assert.equal(c.remotes[0].url, desc.body.endpoint, 'the card remote url equals the GET /mcp endpoint');
  // and the protocol versions match the v14 server card at /.well-known/mcp.json
  const v14 = await get('/.well-known/mcp.json');
  assert.equal(v14.status, 200);
  assert.deepEqual(c.remotes[0].supportedProtocolVersions, v14.body.protocol_versions_supported, 'versions match /.well-known/mcp.json');
  assert.equal(c.remotes[0].url, v14.body.endpoint, 'url matches /.well-known/mcp.json');
  // the catalog entry points at this card, and this card answers here
  const cat = await get('/.well-known/ai-catalog.json');
  assert.equal(cat.body.entries[0].url, `${ORIGIN}/.well-known/mcp-server-card.json`);
  // a trailing slash answers the same card; OPTIONS is CORS; a write is 405
  const slash = await get('/mcp/server-card/');
  assert.equal(slash.status, 200);
  assert.deepEqual(slash.body, c);
  const opt = await worker.fetch(new Request(ORIGIN + '/mcp/server-card', { method: 'OPTIONS' }), env, ctx);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const post = await worker.fetch(new Request(ORIGIN + '/mcp/server-card', { method: 'POST' }), env, ctx);
  assert.equal(post.status, 405);
});

await test('worker: both documents are static — they answer 200 even when every upstream read fails', async () => {
  stubFetch({ veniceFail: true, openrouterFail: true, diemFail: true, surplusMarketsFail: true });
  const w2 = (await import('../worker/index.js?t=v29-static')).default;
  const e2 = { DB: fakeD1() };
  for (const p of ['/.well-known/ai-catalog.json', '/mcp/server-card', '/.well-known/mcp-server-card.json']) {
    const res = await w2.fetch(new Request(ORIGIN + p), e2, ctx);
    assert.equal(res.status, 200, `${p} is static`);
    const j = JSON.parse(await res.text());
    assert.ok(j && typeof j === 'object', `${p} is JSON`);
  }
  stubFetch(); // restore the full fixtures for the remaining checks
});

await test('wiring: the install page and llms.txt link both new paths; 404 list and /api/health name them', async () => {
  const page = await get('/mcp', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('href="/mcp/server-card"'), 'the install page links /mcp/server-card');
  assert.ok(page.text.includes('href="/.well-known/ai-catalog.json"'), 'the install page links /.well-known/ai-catalog.json');
  assert.ok(page.text.includes('application/mcp-server-card+json'), 'the install page names the entry type');
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  for (const s of ['/mcp/server-card', '/.well-known/ai-catalog.json', '/.well-known/mcp-server-card.json', 'application/mcp-server-card+json', 'urn:air:app-runway.automato.workers.dev:mcp:price-board', 'live.automato/price-board', 'dev.workers.automato.app-runway/price-board', 'supportedProtocolVersions']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  for (const v of MCP_PROTOCOL_VERSIONS) assert.ok(llms.text.includes(v), `llms.txt lists protocol version ${v}`);
  const nf = await get('/api/nope');
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/mcp/server-card'), 'the 404 endpoint list names the v1 card');
  assert.ok(nf.body.endpoints.includes('/.well-known/ai-catalog.json'), 'the 404 endpoint list names the AI Catalog');
  const health = await get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.mcp.server_card_v1, `${ORIGIN}/mcp/server-card`);
  assert.equal(health.body.mcp.ai_catalog, `${ORIGIN}/.well-known/ai-catalog.json`);
  assert.equal(health.body.mcp.server_card_well_known, `${ORIGIN}/.well-known/mcp-server-card.json`);
  assert.equal(health.body.mcp.endpoint, `${ORIGIN}/mcp`);
});

await test('usage: the two discovery paths keep their own name and are grouped as other, never a page view', async () => {
  for (const p of ['/.well-known/ai-catalog.json', '/mcp/server-card']) {
    const g = normalizePath(p);
    assert.equal(g.path, p);
    assert.equal(g.path_group, 'other');
  }
});

console.log(failed ? `\n${passed} passed, ${failed} failed` : `\n${passed} passed`);
