// test/registry.test.mjs — the Official MCP Registry manifest for the board's /mcp.
//
// registry/server.json is the manifest published to the Official MCP Registry
// (https://registry.modelcontextprotocol.io), schema 2025-12-11. The board is published under a
// domain-verified namespace (dev.workers.automato.app-runway), which is the reverse-DNS form of
// the host that serves /.well-known/mcp-registry-auth (app-runway.automato.workers.dev). This file
// checks the manifest against that schema's rules and against the board's own constants, so the
// manifest, the server cards and package.json can never drift apart.
//
// The signing keypair is never stored here: GET /.well-known/mcp-registry-auth serves the public
// half (checked in test/v42.test.mjs), and the private half only exists for the moment a
// timestamp is signed.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOARD_VERSION, BOARD_DISPLAY_NAME, BOARD_CANONICAL_ORIGIN, MCP_DIRECTORY_CARD_NAME,
  MCP_REGISTRY_HTTP_PUBKEY, MCP_REGISTRY_AUTH_MARKER, mcpEndpointUrl,
} from '../worker/mcp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const MANIFEST_PATH = path.join(root, 'registry', 'server.json');
const RAW = fs.readFileSync(MANIFEST_PATH, 'utf8');
const DOC = JSON.parse(RAW);

const SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
const REPO = 'https://github.com/automato-live/price-board';
const HOST = new URL(BOARD_CANONICAL_ORIGIN).host; // app-runway.automato.workers.dev
// reverse-DNS namespace of the host: app-runway.automato.workers.dev -> dev.workers.automato.app-runway
const NAMESPACE = HOST.split('.').reverse().join('.');
const NAME = `${NAMESPACE}/price-board`;

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

await test('registry/server.json: exists, is valid JSON, and declares the 2025-12-11 registry schema', async () => {
  assert.ok(RAW.trim().startsWith('{') && RAW.trim().endsWith('}'), 'a JSON object');
  assert.equal(typeof DOC, 'object');
  assert.equal(DOC.$schema, SCHEMA);
  assert.ok(!RAW.includes('private'), 'no private key material in the manifest');
  assert.ok(!RAW.includes('signed_timestamp'), 'no signed timestamp baked into the manifest');
});

await test('name: reverse-DNS of app-runway.automato.workers.dev, exactly one slash, schema pattern and length', async () => {
  assert.equal(HOST, 'app-runway.automato.workers.dev');
  assert.equal(NAMESPACE, 'dev.workers.automato.app-runway');
  assert.equal(NAME, 'dev.workers.automato.app-runway/price-board');
  assert.equal(DOC.name, NAME, 'the manifest name is the reverse-DNS namespace + /price-board');
  assert.equal(DOC.name, MCP_DIRECTORY_CARD_NAME, 'same name as the v43 MCP server card');
  assert.equal(DOC.name.split('/').length, 2, 'exactly one slash');
  assert.match(DOC.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/, 'schema name pattern');
  assert.ok(DOC.name.length >= 3 && DOC.name.length <= 200, 'schema name length 3..200');
});

await test('title and description: title is the board display name; description is 1..100 characters', async () => {
  assert.equal(DOC.title, BOARD_DISPLAY_NAME);
  assert.equal(DOC.title, 'Inference Price Board');
  assert.ok(DOC.title.length >= 1 && DOC.title.length <= 100, 'schema title length 1..100');
  assert.equal(typeof DOC.description, 'string');
  assert.ok(DOC.description.trim().length > 0, 'description is not empty');
  assert.ok(DOC.description.length <= 100, `description is ${DOC.description.length} chars, schema max is 100`);
  for (const venue of ['Venice', 'OpenRouter', 'AntSeed', 'Surplus', 'DeepInfra']) {
    assert.ok(DOC.description.includes(venue), `description names ${venue}`);
  }
});

await test('version: equals package.json and BOARD_VERSION, a concrete semver (never "latest")', async () => {
  assert.equal(DOC.version, PKG.version);
  assert.equal(DOC.version, BOARD_VERSION);
  assert.equal(DOC.version, '45.0.0');
  assert.notEqual(DOC.version, 'latest');
  assert.match(DOC.version, /^\d+\.\d+\.\d+$/, 'a specific version, no range');
  assert.ok(DOC.version.length <= 255);
});

await test('websiteUrl and repository: canonical board host, the public repo on GitHub', async () => {
  assert.equal(DOC.websiteUrl, BOARD_CANONICAL_ORIGIN);
  assert.equal(DOC.websiteUrl, 'https://app-runway.automato.workers.dev');
  assert.equal(new URL(DOC.websiteUrl).protocol, 'https:');
  assert.deepEqual(DOC.repository, { url: REPO, source: 'github' });
  assert.equal(new URL(DOC.repository.url).host, 'github.com');
});

await test('remotes: one streamable-http remote at https://app-runway.automato.workers.dev/mcp, same URL as the cards', async () => {
  assert.ok(Array.isArray(DOC.remotes), 'remotes is an array');
  assert.equal(DOC.remotes.length, 1);
  assert.deepEqual(DOC.remotes[0], { type: 'streamable-http', url: 'https://app-runway.automato.workers.dev/mcp' });
  assert.equal(DOC.remotes[0].url, mcpEndpointUrl(BOARD_CANONICAL_ORIGIN), 'built by the shared mcpEndpointUrl()');
  assert.equal(DOC.remotes[0].url, `${BOARD_CANONICAL_ORIGIN}/mcp`);
  assert.ok(['streamable-http', 'sse'].includes(DOC.remotes[0].type), 'schema RemoteTransport type');
});

await test('no local package: a hosted remote-only server (no packages key), so nothing to install', async () => {
  assert.equal(DOC.packages, undefined, 'no packages: the board is a hosted streamable-http remote');
});

await test('domain verification: the marker served for this host carries a raw 32-byte Ed25519 key, format v=MCPv1', async () => {
  const expected = `v=MCPv1; k=ed25519; p=${MCP_REGISTRY_HTTP_PUBKEY}\n`;
  assert.equal(MCP_REGISTRY_AUTH_MARKER, expected);
  const key = Buffer.from(MCP_REGISTRY_HTTP_PUBKEY, 'base64');
  assert.equal(key.length, 32, 'raw 32-byte Ed25519 public key');
  assert.equal(key.toString('base64'), MCP_REGISTRY_HTTP_PUBKEY, 'canonical base64 (no padding drift)');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(pub.asymmetricKeyType, 'ed25519');
});

await test('wiring: npm test runs this file', async () => {
  assert.ok(PKG.scripts.test.includes('test/registry.test.mjs'), 'npm test runs test/registry.test.mjs');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
