// test/v44.test.mjs — price-board v44: publish the board's /mcp to the Official MCP Registry from
// inside the worker.
//
// The registry's HTTP domain auth only accepts an Ed25519 signature over an RFC3339 timestamp
// within ±15 seconds of the request, so the worker signs and POSTs at call time:
//   1. lazy WebCrypto Ed25519 keypair stored base64 in D1 table registry_key (never logged/returned);
//   2. GET /.well-known/mcp-registry-auth serves the marker from storage when a key exists, else the
//      MCP_REGISTRY_AUTH_MARKER constant (200 text/plain, Cache-Control: no-store);
//   3. POST /api/registry/publish (also /registry/publish) signs the current UTC timestamp (no
//      milliseconds, the timestamp string alone), POSTs /v0.1/auth/http (fallback /v0/auth/http on
//      404), then POSTs the registry/server.json manifest to /v0.1/publish (fallback /v0/publish),
//      and answers compact JSON {ok, stage, status, detail};
//   4. last_attempt is stored; a second call within 60 seconds is refused with 429.
//
// Storage and fetch are mocked here; no network and no real D1.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  registryAuthMarker, ensureRegistryKey, signRegistryTimestamp, publishToRegistry,
  registryPublishHttpStatus,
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

// ── storage mock: an in-memory registry_key table with the exact SQL registry.js runs ──
function mockDB() {
  const state = { row: null, inserts: 0, updates: 0, created: false, alters: 0 };
  const queries = [];
  const db = {
    prepare(sql) {
      queries.push(sql);
      let args = [];
      const s = {
        bind(...a) { args = a; return s; },
        async first() {
          if (/SELECT pubkey, privkey, last_attempt FROM registry_key WHERE id = 1/.test(sql)) {
            return state.row ? { ...state.row } : null;
          }
          return null;
        },
        async run() {
          if (/CREATE TABLE IF NOT EXISTS registry_key/.test(sql)) { state.created = true; return { success: true }; }
          if (/ALTER TABLE registry_key ADD COLUMN last_attempt TEXT/.test(sql)) { state.alters++; return { success: true }; }
          if (/INSERT OR IGNORE INTO registry_key \(id, pubkey, privkey, created_at, last_attempt\) VALUES \(1, \?, \?, \?, NULL\)/.test(sql)) {
            state.inserts++;
            if (!state.row) state.row = { id: 1, pubkey: args[0], privkey: args[1], created_at: args[2], last_attempt: null };
            return { success: true };
          }
          if (/UPDATE registry_key SET last_attempt = \? WHERE id = 1/.test(sql)) {
            state.updates++;
            if (state.row) state.row.last_attempt = args[0];
            return { success: true };
          }
          return { success: true };
        },
      };
      return s;
    },
  };
  return { db, state, queries };
}

// ── fetch mock: records every call, answers the registry paths ──
function mockFetch(handlers) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const rec = { url: u, method: init.method ?? 'GET', headers: init.headers ?? {}, body };
    calls.push(rec);
    for (const [re, handler] of handlers) {
      if (re.test(u)) {
        const out = typeof handler === 'function' ? handler(rec, calls.length) : handler;
        return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('not stubbed: ' + u, { status: 404 });
  };
  return { fn, calls };
}

const freshWorker = async (tag) => (await import(`../worker/index.js?t=v44-${tag}`)).default;

const call = async (worker, env, pathName, method = 'POST') => {
  const res = await worker.fetch(new Request(ORIGIN + pathName, { method }), env, { waitUntil: (p) => p });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* text */ }
  return { res, text, body };
};

// ── 1. constants, manifest and version wiring ──
await test('manifest: REGISTRY_SERVER_JSON equals registry/server.json exactly, version 50.0.0, description <= 100 chars', async () => {
  assert.deepEqual(REGISTRY_SERVER_JSON, SERVER_JSON, 'the published body is the manifest file');
  assert.equal(SERVER_JSON.version, '50.0.0');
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

await test('constants: domain, registry base, auth/publish paths and the 60s rate limit', async () => {
  assert.equal(REGISTRY_DOMAIN, 'app-runway.automato.workers.dev');
  assert.equal(REGISTRY_BASE, 'https://registry.modelcontextprotocol.io');
  assert.deepEqual(REGISTRY_AUTH_PATHS, ['/v0.1/auth/http', '/v0/auth/http']);
  assert.deepEqual(REGISTRY_PUBLISH_PATHS, ['/v0.1/publish', '/v0/publish']);
  assert.equal(REGISTRY_MARKER_PATH, '/.well-known/mcp-registry-auth');
  assert.equal(REGISTRY_RATE_LIMIT_MS, 60000);
  assert.ok(/CREATE TABLE IF NOT EXISTS registry_key/.test(REGISTRY_KEY_DDL));
  assert.equal(REGISTRY_SERVER_JSON.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
});

await test('wiring: version 50.0.0 in package.json / BOARD_VERSION / server card; npm test runs this file', async () => {
  assert.equal(PKG.version, '50.0.0');
  assert.equal(BOARD_VERSION, '50.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '50.0.0');
  assert.ok(PKG.scripts.test.includes('test/v44.test.mjs'), 'npm test runs test/v44.test.mjs');
  assert.ok(PKG.description.startsWith('v50'), 'package.json describes v46');
  assert.ok(PKG.description.startsWith('v50'), 'package.json describes the current version (v48)');
});

await test('timestamp: RFC3339 UTC without milliseconds', async () => {
  assert.equal(formatRegistryTimestamp(new Date('2027-01-01T08:09:10.123Z')), '2027-01-01T08:09:10Z');
  assert.equal(formatRegistryTimestamp(new Date('2027-01-01T00:00:00.000Z')), '2027-01-01T00:00:00Z');
  assert.match(formatRegistryTimestamp(new Date()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

await test('marker helpers: isRawEd25519Pubkey accepts the fallback constant, extractRegistryToken reads all shapes', async () => {
  assert.equal(isRawEd25519Pubkey(MCP_REGISTRY_HTTP_PUBKEY), true);
  assert.equal(isRawEd25519Pubkey('not-base64!'), false);
  assert.equal(isRawEd25519Pubkey(Buffer.from('short').toString('base64')), false);
  assert.equal(extractRegistryToken({ registry_token: 'a' }), 'a');
  assert.equal(extractRegistryToken({ token: 'b' }), 'b');
  assert.equal(extractRegistryToken({ access_token: 'c' }), 'c');
  assert.equal(extractRegistryToken({ data: { registry_token: 'd' } }), 'd');
  assert.equal(extractRegistryToken({}), null);
});

await test('http status mapping: 200 ok, 429 rate limit, 502 upstream, 503 storage', async () => {
  assert.equal(registryPublishHttpStatus({ ok: true, stage: 'publish', status: 200, detail: '' }), 200);
  assert.equal(registryPublishHttpStatus({ ok: false, stage: 'rate_limit', status: 429, detail: '' }), 429);
  assert.equal(registryPublishHttpStatus({ ok: false, stage: 'auth', status: 401, detail: '' }), 502);
  assert.equal(registryPublishHttpStatus({ ok: false, stage: 'storage', status: 503, detail: '' }), 503);
});

// ── 2. the well-known marker: fallback constant, then the stored key ──
await test('worker: GET /.well-known/mcp-registry-auth without a stored key serves the fallback constant, no-store', async () => {
  const worker = await freshWorker('marker-fallback');
  const env = { DB: mockDB().db };
  const r = await call(worker, env, '/.well-known/mcp-registry-auth', 'GET');
  assert.equal(r.res.status, 200);
  assert.ok(r.res.headers.get('content-type').includes('text/plain'));
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
  assert.equal(r.text, MCP_REGISTRY_AUTH_MARKER);
  assert.equal(r.text, `v=MCPv1; k=ed25519; p=${MCP_REGISTRY_HTTP_PUBKEY}\n`);
  // a DB whose SELECT returns nothing (the fakeD1 fixture used by the older suites) also falls back
  const r2 = await call(worker, { DB: fakeD1() }, '/.well-known/mcp-registry-auth', 'GET');
  assert.equal(r2.text, MCP_REGISTRY_AUTH_MARKER);
  // and a DB that throws does too
  const throwing = { DB: { prepare() { throw new Error('db down'); } } };
  assert.equal(await registryAuthMarker(throwing), MCP_REGISTRY_AUTH_MARKER);
  // no DB at all
  assert.equal(await registryAuthMarker({}), MCP_REGISTRY_AUTH_MARKER);
});

// ── 3. the publish flow: keypair, signature, auth, publish ──
await test('publish: signs the timestamp sent, posts server.json, returns {ok, stage, status, detail} without secrets', async () => {
  const { db, state } = mockDB();
  const env = { DB: db };
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-secret-123456' } }],
    [/\/v0\.1\/publish$/, { status: 200, body: { status: 'published', message: 'server published' } }],
  ]);
  globalThis.fetch = mf.fn;
  const worker = await freshWorker('publish-ok');
  const r = await call(worker, env, '/api/registry/publish');
  assert.equal(r.res.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['detail', 'ok', 'stage', 'status'], 'compact JSON: only the four keys');
  assert.equal(r.body.ok, true);
  assert.equal(r.body.stage, 'publish');
  assert.equal(r.body.status, 200);
  assert.ok(typeof r.body.detail === 'string' && r.body.detail.length > 0);
  assert.ok(!r.text.includes('tok-secret-123456'), 'the token never leaves in the response');
  assert.ok(!r.text.includes(state.row.privkey), 'the private key never leaves in the response');
  assert.ok(!r.text.includes('privkey'), 'no private key field in the response');

  // the keypair was generated and stored: raw 32-byte public key, pkcs8 private key, base64
  assert.equal(state.inserts, 1, 'one keypair generated and stored');
  assert.equal(state.created, true, 'CREATE TABLE IF NOT EXISTS registry_key ran');
  assert.ok(isRawEd25519Pubkey(state.row.pubkey), 'stored pubkey is base64 of 32 raw bytes');
  const privBytes = Buffer.from(state.row.privkey, 'base64');
  assert.ok(privBytes.length > 0);
  const privKey = crypto.createPrivateKey({ key: privBytes, format: 'der', type: 'pkcs8' });
  assert.equal(privKey.asymmetricKeyType, 'ed25519');

  // the two registry calls, in order
  assert.equal(mf.calls.length, 2);
  assert.equal(mf.calls[0].url, 'https://registry.modelcontextprotocol.io/v0.1/auth/http');
  assert.equal(mf.calls[0].method, 'POST');
  assert.equal(mf.calls[1].url, 'https://registry.modelcontextprotocol.io/v0.1/publish');
  assert.equal(mf.calls[1].method, 'POST');

  // auth body: domain + RFC3339 timestamp + hex signature over the timestamp string alone
  const authBody = mf.calls[0].body;
  assert.deepEqual(Object.keys(authBody).sort(), ['domain', 'signed_timestamp', 'timestamp']);
  assert.equal(authBody.domain, 'app-runway.automato.workers.dev');
  assert.match(authBody.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(authBody.signed_timestamp, /^[0-9a-f]{128}$/, '64-byte Ed25519 signature, hex');
  // the signed message equals the timestamp sent: verify over exactly body.timestamp bytes
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(state.row.pubkey, 'base64')]);
  const pubKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(
    crypto.verify(null, Buffer.from(authBody.timestamp, 'utf8'), pubKey, Buffer.from(authBody.signed_timestamp, 'hex')),
    true,
    'signature verifies over the exact timestamp string that was sent',
  );
  assert.equal(
    crypto.verify(null, Buffer.from('x' + authBody.timestamp, 'utf8'), pubKey, Buffer.from(authBody.signed_timestamp, 'hex')),
    false,
    'a domain-prefixed message would not verify: the proof is the timestamp alone',
  );

  // publish body equals registry/server.json; bearer token in the header
  assert.equal(mf.calls[1].headers.authorization, 'Bearer tok-secret-123456');
  assert.deepEqual(mf.calls[1].body, SERVER_JSON);
  assert.deepEqual(mf.calls[1].body, REGISTRY_SERVER_JSON);

  // the marker route now serves the stored pubkey, no-store
  const marker = await call(worker, env, '/.well-known/mcp-registry-auth', 'GET');
  assert.equal(marker.res.status, 200);
  assert.equal(marker.res.headers.get('cache-control'), 'no-store');
  assert.equal(marker.text, `v=MCPv1; k=ed25519; p=${state.row.pubkey}\n`);
  assert.notEqual(marker.text, MCP_REGISTRY_AUTH_MARKER, 'the stored key replaced the constant');
});

await test('publish: the /registry/publish alias answers the same way, and key reuse keeps the same pubkey', async () => {
  const { db, state } = mockDB();
  const env = { DB: db };
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { token: 'tok-alias-987654' } }],
    [/\/v0\.1\/publish$/, { status: 200, body: { status: 'published' } }],
  ]);
  globalThis.fetch = mf.fn;
  const worker = await freshWorker('publish-alias');
  const first = await call(worker, env, '/registry/publish');
  assert.equal(first.res.status, 200);
  assert.equal(first.body.ok, true);
  const pubkey = state.row.pubkey;
  // simulate 61 seconds passing
  state.row.last_attempt = new Date(Date.now() - 61000).toISOString();
  const second = await call(worker, env, '/registry/publish/');
  assert.equal(second.res.status, 200);
  assert.equal(second.body.ok, true);
  assert.equal(state.inserts, 1, 'the stored keypair is reused, never regenerated');
  assert.equal(state.row.pubkey, pubkey);
  // both signatures verify against the same pubkey
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubkey, 'base64')]);
  const pubKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  for (const idx of [0, 2]) {
    const b = mf.calls[idx].body;
    assert.equal(crypto.verify(null, Buffer.from(b.timestamp, 'utf8'), pubKey, Buffer.from(b.signed_timestamp, 'hex')), true);
  }
});

await test('publish: a pre-seeded stored keypair is imported and used (signature verifies against it)', async () => {
  const { db, state } = mockDB();
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const rawPub = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', kp.publicKey)).toString('base64');
  const pkcs8 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', kp.privateKey)).toString('base64');
  state.row = { id: 1, pubkey: rawPub, privkey: pkcs8, created_at: '2027-01-01T00:00:00.000Z', last_attempt: null };
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { access_token: 'tok-seeded-555555' } }],
    [/\/v0\.1\/publish$/, { status: 200, body: { status: 'published' } }],
  ]);
  globalThis.fetch = mf.fn;
  const out = await publishToRegistry({ DB: db }, { fetchImpl: mf.fn, now: () => new Date('2027-01-01T12:34:56.789Z') });
  assert.equal(out.ok, true);
  assert.equal(state.inserts, 0, 'no new keypair generated when one is stored');
  const b = mf.calls[0].body;
  assert.equal(b.timestamp, '2027-01-01T12:34:56Z');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(rawPub, 'base64')]);
  const pubKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, Buffer.from(b.timestamp, 'utf8'), pubKey, Buffer.from(b.signed_timestamp, 'hex')), true);
});

// ── 4. the 60-second rate limit ──
await test('rate limit: a second call within 60 seconds returns 429 and makes no registry call', async () => {
  const { db, state } = mockDB();
  const env = { DB: db };
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-rl-123456' } }],
    [/\/v0\.1\/publish$/, { status: 200, body: { status: 'published' } }],
  ]);
  globalThis.fetch = mf.fn;
  const worker = await freshWorker('rate-limit');
  const first = await call(worker, env, '/api/registry/publish');
  assert.equal(first.res.status, 200);
  const callsAfterFirst = mf.calls.length;
  assert.equal(callsAfterFirst, 2);
  assert.ok(state.row.last_attempt, 'last_attempt was stored');

  const second = await call(worker, env, '/api/registry/publish');
  assert.equal(second.res.status, 429);
  assert.equal(second.body.ok, false);
  assert.equal(second.body.stage, 'rate_limit');
  assert.equal(second.body.status, 429);
  assert.equal(mf.calls.length, callsAfterFirst, 'no registry request on a rate-limited call');
  assert.ok(!second.text.includes('tok-rl-123456'));

  // the alias is rate-limited by the same stored last_attempt
  const third = await call(worker, env, '/registry/publish');
  assert.equal(third.res.status, 429);
  assert.equal(third.body.stage, 'rate_limit');

  // past 60 seconds the next call goes through
  state.row.last_attempt = new Date(Date.now() - 61000).toISOString();
  const fourth = await call(worker, env, '/api/registry/publish');
  assert.equal(fourth.res.status, 200);
  assert.equal(fourth.body.ok, true);
  assert.equal(mf.calls.length, callsAfterFirst + 2);
});

await test('rate limit: publishToRegistry honours injected now() — 30s later is 429, 61s later is ok', async () => {
  const { db } = mockDB();
  const env = { DB: db };
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-clock-123456' } }],
    [/\/v0\.1\/publish$/, { status: 200, body: { status: 'published' } }],
  ]);
  const t0 = new Date('2027-01-01T10:00:00.000Z');
  const a = await publishToRegistry(env, { fetchImpl: mf.fn, now: () => t0 });
  assert.equal(a.ok, true);
  const b = await publishToRegistry(env, { fetchImpl: mf.fn, now: () => new Date(t0.getTime() + 30000) });
  assert.deepEqual({ ok: b.ok, stage: b.stage, status: b.status }, { ok: false, stage: 'rate_limit', status: 429 });
  assert.equal(mf.calls.length, 2, 'the 30s-later call never reached the registry');
  const c = await publishToRegistry(env, { fetchImpl: mf.fn, now: () => new Date(t0.getTime() + 61000) });
  assert.equal(c.ok, true);
  assert.equal(mf.calls.length, 4);
  assert.equal(mf.calls[2].body.timestamp, '2027-01-01T10:01:01Z');
});

// ── 5. /v0.1 -> /v0 fallbacks and error shapes ──
await test('fallback: /v0.1 auth 404 retries /v0/auth/http, then publishes to /v0/publish', async () => {
  const { db } = mockDB();
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 404, body: { error: 'not found' } }],
    [/\/v0\/auth\/http$/, { status: 200, body: { registry_token: 'tok-v0-123456' } }],
    [/\/v0\.1\/publish$/, { status: 404, body: { error: 'not found' } }],
    [/\/v0\/publish$/, { status: 200, body: { status: 'published' } }],
  ]);
  const out = await publishToRegistry({ DB: db }, { fetchImpl: mf.fn, now: () => new Date('2027-01-01T11:00:00Z') });
  assert.equal(out.ok, true);
  assert.equal(out.stage, 'publish');
  assert.equal(out.status, 200);
  assert.deepEqual(mf.calls.map((c) => new URL(c.url).pathname), ['/v0.1/auth/http', '/v0/auth/http', '/v0/publish']);
  assert.equal(mf.calls[2].headers.authorization, 'Bearer tok-v0-123456');
  assert.deepEqual(mf.calls[2].body, SERVER_JSON);
});

await test('fallback: /v0.1 auth ok but /v0.1 publish 404 retries /v0/publish', async () => {
  const { db } = mockDB();
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-mixed-123456' } }],
    [/\/v0\.1\/publish$/, { status: 404, body: { error: 'not found' } }],
    [/\/v0\/publish$/, { status: 200, body: { status: 'published' } }],
  ]);
  const out = await publishToRegistry({ DB: db }, { fetchImpl: mf.fn, now: () => new Date('2027-01-01T11:00:00Z') });
  assert.equal(out.ok, true);
  assert.deepEqual(mf.calls.map((c) => new URL(c.url).pathname), ['/v0.1/auth/http', '/v0.1/publish', '/v0/publish']);
});

await test('errors: auth 401 and a tokenless 200 are stage "auth" 502 with no secrets; a publish 422 is stage "publish"', async () => {
  const { db } = mockDB();
  const mf401 = mockFetch([[/\/v0\.1\/auth\/http$/, { status: 401, body: { error: 'signature invalid' } }]]);
  const a = await publishToRegistry({ DB: db }, { fetchImpl: mf401.fn, now: () => new Date('2027-01-01T11:00:00Z') });
  assert.equal(a.ok, false);
  assert.equal(a.stage, 'auth');
  assert.equal(a.status, 401);
  assert.equal(registryPublishHttpStatus(a), 502);

  const { db: db2 } = mockDB();
  const mfNoTok = mockFetch([[/\/v0\.1\/auth\/http$/, { status: 200, body: { ok: true } }]]);
  const b = await publishToRegistry({ DB: db2 }, { fetchImpl: mfNoTok.fn, now: () => new Date('2027-01-01T11:00:00Z') });
  assert.equal(b.ok, false);
  assert.equal(b.stage, 'auth');
  assert.match(b.detail, /no token/i);

  const { db: db3 } = mockDB();
  const mf422 = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-pub-err-123456' } }],
    [/\/v0\.1\/publish$/, { status: 422, body: { error: 'version already published' } }],
  ]);
  const c = await publishToRegistry({ DB: db3 }, { fetchImpl: mf422.fn, now: () => new Date('2027-01-01T11:00:00Z') });
  assert.equal(c.ok, false);
  assert.equal(c.stage, 'publish');
  assert.equal(c.status, 422);
  assert.match(c.detail, /version already published/);
  assert.ok(!JSON.stringify(c).includes('tok-pub-err-123456'), 'the token is never in the result');
});

await test('storage: no DB is 503 stage "storage"; the route refuses GET with 405 and answers OPTIONS 204', async () => {
  const out = await publishToRegistry({}, {});
  assert.deepEqual({ ok: out.ok, stage: out.stage, status: out.status }, { ok: false, stage: 'storage', status: 503 });
  const worker = await freshWorker('methods');
  const env = { DB: mockDB().db };
  const get = await call(worker, env, '/api/registry/publish', 'GET');
  assert.equal(get.res.status, 405);
  assert.equal(get.res.headers.get('allow'), 'POST, OPTIONS');
  const opt = await worker.fetch(new Request(ORIGIN + '/api/registry/publish', { method: 'OPTIONS' }), env, { waitUntil: (p) => p });
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  const alias = await call(worker, env, '/registry/publish', 'GET');
  assert.equal(alias.res.status, 405);
});

await test('ensureRegistryKey: generates once, stores base64 pubkey (32 raw bytes) + pkcs8 private key, returns the signer', async () => {
  const { db, state } = mockDB();
  const env = { DB: db };
  const k1 = await ensureRegistryKey(env);
  assert.equal(k1.created, true);
  assert.equal(isRawEd25519Pubkey(k1.pubkey), true);
  assert.equal(k1.privateKey.type, 'private');
  const sig = await signRegistryTimestamp(k1.privateKey, '2027-01-01T00:00:00Z');
  assert.match(sig, /^[0-9a-f]{128}$/);
  const k2 = await ensureRegistryKey(env);
  assert.equal(k2.created, false);
  assert.equal(k2.pubkey, k1.pubkey, 'the stored key is reused');
  assert.equal(state.inserts, 1);
  // the private key is not on the returned object as a string
  assert.equal(typeof k1.privateKey, 'object');
  assert.ok(!JSON.stringify({ pubkey: k1.pubkey, created: k1.created }).includes(state.row.privkey));
});

console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed > 0) process.exitCode = 1;
