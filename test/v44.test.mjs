// test/v44.test.mjs — the v44 registry constants and helpers that v53 keeps.
//
// v44 introduced publishing the board's /mcp to the Official MCP Registry from inside the worker.
// v53 (worker/registry.js, test/v53.test.mjs) rebuilt that flow on the domain-verified namespace
// dev.workers.automato.app-runway/price-board with the mcp_registry_key / mcp_registry_publish
// tables, the /.well-known/mcp-registry-auth marker handled first in fetch (public, max-age=300)
// and the /api/registry/status + /api/registry/publish routes. This file keeps the pieces v44
// defined that are still shared: the constants, the manifest equality, the timestamp format, the
// marker helpers and the status mapping.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOARD_VERSION, MCP_REGISTRY_HTTP_PUBKEY, MCP_REGISTRY_AUTH_MARKER,
  mcpServerCardV1, mcpEndpointUrl,
} from '../worker/mcp.js';
import {
  REGISTRY_DOMAIN, REGISTRY_BASE, REGISTRY_AUTH_PATHS, REGISTRY_PUBLISH_PATHS,
  REGISTRY_MARKER_PATH, REGISTRY_RATE_LIMIT_MS, REGISTRY_SERVER_JSON, REGISTRY_KEY_DDL,
  REGISTRY_SERVER_NAME, REGISTRY_DESCRIPTION,
  formatRegistryTimestamp, isRawEd25519Pubkey, extractRegistryToken,
  registryAuthMarker, registryPublishHttpStatus,
} from '../worker/registry.js';
import { fakeD1 } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SERVER_JSON = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
const ORIGIN = 'https://app-runway.automato.workers.dev';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

await test('manifest: REGISTRY_SERVER_JSON equals registry/server.json exactly, version 60.0.0, description <= 100 chars', async () => {
  // v54: registry/server.json is the default entry's manifest plus its entries list; the published body is the manifest alone
  assert.deepEqual(REGISTRY_SERVER_JSON, (({ entries, ...rest }) => rest)(SERVER_JSON), 'the published body is the manifest file minus its v54 entries list');
  assert.deepEqual(SERVER_JSON.entries.map((e) => e.entry), ['price-board', 'inference-prices', 'venice-prices', 'antseed-prices', 'llm-prices'], 'server.json carries the entries');
  assert.equal(SERVER_JSON.version, '60.0.0');
  assert.equal(SERVER_JSON.version, PKG.version);
  assert.equal(SERVER_JSON.version, BOARD_VERSION);
  assert.equal(REGISTRY_SERVER_JSON.name, 'dev.workers.automato.app-runway/price-board');
  assert.equal(REGISTRY_SERVER_JSON.name, REGISTRY_SERVER_NAME);
  assert.ok(REGISTRY_SERVER_JSON.description.length <= 100, `description is ${REGISTRY_SERVER_JSON.description.length} chars`);
  assert.equal(REGISTRY_SERVER_JSON.description, REGISTRY_DESCRIPTION);
  assert.equal(REGISTRY_SERVER_JSON.websiteUrl, ORIGIN);
  assert.deepEqual(REGISTRY_SERVER_JSON.remotes, [{ type: 'streamable-http', url: mcpEndpointUrl(ORIGIN) }]);
  assert.equal(REGISTRY_SERVER_JSON.remotes[0].url, 'https://app-runway.automato.workers.dev/mcp');
});

await test('constants: domain, registry base, auth/publish paths, the marker path and the key table DDL', async () => {
  assert.equal(REGISTRY_DOMAIN, 'app-runway.automato.workers.dev');
  assert.equal(REGISTRY_BASE, 'https://registry.modelcontextprotocol.io');
  assert.deepEqual(REGISTRY_AUTH_PATHS, ['/v0.1/auth/http']);
  assert.deepEqual(REGISTRY_PUBLISH_PATHS, ['/v0.1/publish']);
  assert.equal(REGISTRY_MARKER_PATH, '/.well-known/mcp-registry-auth');
  assert.equal(REGISTRY_RATE_LIMIT_MS, 60000);
  assert.ok(/CREATE TABLE IF NOT EXISTS mcp_registry_key/.test(REGISTRY_KEY_DDL));
  assert.equal(REGISTRY_SERVER_JSON.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
});

await test('wiring: version 60.0.0 in package.json / BOARD_VERSION / server card; npm test runs this file', async () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.ok(PKG.scripts.test.includes('test/v44.test.mjs'), 'npm test runs test/v44.test.mjs');
  assert.ok(PKG.description.startsWith('v60'), 'package.json describes the current version (v53)');
});

await test('timestamp: RFC3339 UTC without milliseconds', async () => {
  assert.equal(formatRegistryTimestamp(new Date('2027-01-01T08:09:10.123Z')), '2027-01-01T08:09:10Z');
  assert.equal(formatRegistryTimestamp(new Date('2027-01-01T00:00:00.000Z')), '2027-01-01T00:00:00Z');
  assert.match(formatRegistryTimestamp(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

await test('marker helpers: isRawEd25519Pubkey accepts the fallback constant, extractRegistryToken reads all shapes', async () => {
  assert.equal(isRawEd25519Pubkey(MCP_REGISTRY_HTTP_PUBKEY), true);
  assert.equal(isRawEd25519Pubkey('not-base64!'), false);
  assert.equal(isRawEd25519Pubkey(''), false);
  assert.equal(extractRegistryToken({ registry_token: 'a' }), 'a');
  assert.equal(extractRegistryToken({ token: 'b' }), 'b');
  assert.equal(extractRegistryToken({ access_token: 'c' }), 'c');
  assert.equal(extractRegistryToken({ data: { registry_token: 'd' } }), 'd');
  assert.equal(extractRegistryToken({}), null);
  assert.equal(MCP_REGISTRY_AUTH_MARKER, `v=MCPv1; k=ed25519; p=${MCP_REGISTRY_HTTP_PUBKEY}\n`);
});

await test('http status mapping: 200 ok, 503 storage, 502 upstream', async () => {
  assert.equal(registryPublishHttpStatus({ ok: true }), 200);
  assert.equal(registryPublishHttpStatus({ ok: false, error_class: 'storage' }), 503);
  assert.equal(registryPublishHttpStatus({ ok: false, error_class: 'auth' }), 502);
  assert.equal(registryPublishHttpStatus({ ok: false, error_class: 'publish' }), 502);
});

await test('marker fallback: registryAuthMarker never throws — constant on a DB that throws, no DB, or an empty fixture', async () => {
  assert.equal(await registryAuthMarker({ DB: { prepare() { throw new Error('db down'); } } }), MCP_REGISTRY_AUTH_MARKER);
  assert.equal(await registryAuthMarker({}), MCP_REGISTRY_AUTH_MARKER);
  assert.equal(await registryAuthMarker({ DB: fakeD1() }), MCP_REGISTRY_AUTH_MARKER);
});

console.log(`\nv44: ${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed > 0) process.exitCode = 1;
