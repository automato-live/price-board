// test/v53.test.mjs — the board publishes its /mcp to the OFFICIAL MCP REGISTRY from inside the
// worker (registry.modelcontextprotocol.io, namespace dev.workers.automato.app-runway/price-board,
// auth domain app-runway.automato.workers.dev):
//   1. ensureKey: ONE Ed25519 pair generated with WebCrypto, stored base64 (pkcs8 + raw 32-byte
//      public) in D1 table mcp_registry_key, idempotent, v44 registry_key keys migrated;
//   2. signTimestamp: PKCS8 import, sign the timestamp string alone, lowercase hex, verifies;
//   3. wellKnownAuth / GET /.well-known/mcp-registry-auth: handled FIRST in fetch, text/plain
//      "v=MCPv1; k=ed25519; p=<pub>\n", Cache-Control public, max-age=300, 503 class-only on a
//      failed D1 read;
//   4. manifest(version) == registry/server.json, name/url/description rules, version 60.0.0;
//   5. publish(): /v0.1/auth/http -> token, /v0.1/validate, /v0.1/publish; ok row and failing row
//      in mcp_registry_publish (class-only errors, last 10 kept), no key or token in any output;
//   6. routes: GET /api/registry/status (never the private key), POST /api/registry/publish
//      (one run in flight at a time), 405/204/OPTIONS;
//   7. docs wiring: version 60.0.0 everywhere, llms.txt + /api-docs + the /mcp page name the
//      registry listing and /.well-known/mcp-registry-auth; npm test runs this file.
//
// Storage and fetch are mocked; no network and no real D1.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOARD_VERSION, MCP_REGISTRY_HTTP_PUBKEY, MCP_REGISTRY_AUTH_MARKER, mcpServerCardV1, mcpDescription, mcpDescriptionHtml,
} from '../worker/mcp.js';
import {
  REGISTRY_DOMAIN, REGISTRY_BASE, REGISTRY_AUTH_PATH, REGISTRY_VALIDATE_PATH, REGISTRY_PUBLISH_PATH,
  REGISTRY_MARKER_PATH, REGISTRY_SERVER_NAME, REGISTRY_DESCRIPTION, REGISTRY_SCHEMA, REGISTRY_TIMEOUT_MS,
  REGISTRY_KEY_DDL, REGISTRY_PUBLISH_DDL, REGISTRY_PUBLISH_KEEP,
  manifest, REGISTRY_SERVER_JSON, ensureKey, signTimestamp, wellKnownAuth, markerText, markerFor,
  publish, registryStatus, lastPublish, registryPublishHttpStatus, errorClass, isRawEd25519Pubkey,
  extractRegistryToken, formatRegistryTimestamp,
} from '../worker/registry.js';
import { llmsTxt } from '../worker/lib.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SERVER_JSON = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
const WORKER_SRC = fs.readFileSync(path.join(root, 'worker', 'index.js'), 'utf8');
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker', 'site-pages.js'), 'utf8');
const MCP_SRC = fs.readFileSync(path.join(root, 'worker', 'mcp.js'), 'utf8');
const ORIGIN = 'https://app-runway.automato.workers.dev';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── an in-memory D1 with exactly the SQL worker/registry.js runs ──
function fakeRegistryDB() {
  const state = { key: null, legacy: null, publishes: [], keyInserts: 0, failPrepare: false, failSelect: null };
  const db = {
    prepare(sql) {
      if (state.failPrepare) throw new Error('d1 down');
      let args = [];
      const s = {
        bind(...a) { args = a; return s; },
        async first() {
          if (state.failSelect && state.failSelect.test(sql)) throw new Error('d1 read failed');
          if (/SELECT pkcs8_b64, pub_b64, created_at FROM mcp_registry_key WHERE id = 1/.test(sql)) return state.key ? { ...state.key } : null;
          if (/SELECT pub_b64, created_at FROM mcp_registry_key WHERE id = 1/.test(sql)) return state.key ? { pub_b64: state.key.pub_b64, created_at: state.key.created_at } : null;
          if (/SELECT pubkey, privkey, created_at FROM registry_key WHERE id = 1/.test(sql)) return state.legacy ? { ...state.legacy } : null;
          if (/SELECT pubkey, created_at FROM registry_key WHERE id = 1/.test(sql)) return state.legacy ? { pubkey: state.legacy.pubkey, created_at: state.legacy.created_at } : null;
          if (/SELECT at, ok, steps FROM mcp_registry_publish ORDER BY id DESC LIMIT 1/.test(sql)) {
            const last = state.publishes[state.publishes.length - 1];
            return last ? { at: last.at, ok: last.ok, steps: last.steps } : null;
          }
          return null;
        },
        async run() {
          if (/CREATE TABLE IF NOT EXISTS mcp_registry_key/.test(sql)) return { success: true };
          if (/CREATE TABLE IF NOT EXISTS mcp_registry_publish/.test(sql)) return { success: true };
          if (/INSERT OR IGNORE INTO mcp_registry_key \(id, pkcs8_b64, pub_b64, created_at\) VALUES \(1, \?, \?, \?\)/.test(sql)) {
            state.keyInserts++;
            if (!state.key) state.key = { id: 1, pkcs8_b64: args[0], pub_b64: args[1], created_at: args[2] };
            return { success: true };
          }
          if (/INSERT INTO mcp_registry_publish \(at, ok, steps\) VALUES \(\?, \?, \?\)/.test(sql)) {
            state.publishes.push({ id: state.publishes.length + 1, at: args[0], ok: args[1], steps: args[2] });
            return { success: true };
          }
          if (/DELETE FROM mcp_registry_publish WHERE id NOT IN/.test(sql)) {
            const keep = Number(args[0]) || 10;
            if (state.publishes.length > keep) state.publishes = state.publishes.slice(-keep);
            return { success: true };
          }
          return { success: true };
        },
      };
      return s;
    },
  };
  return { db, state };
}

function mockFetch(handlers) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    const rec = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body, hasSignal: !!init.signal };
    calls.push(rec);
    for (const [re, h] of handlers) {
      if (re.test(String(url))) {
        const out = typeof h === 'function' ? await h(rec) : h;
        if (out && out.throw) throw out.throw;
        return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('not stubbed: ' + url, { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

const freshWorker = async (tag) => (await import(`../worker/index.js?t=v53-${tag}`)).default;
const call = async (worker, env, pathName, method = 'GET', body = undefined) => {
  const init = { method };
  if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers = { 'content-type': 'application/json' }; }
  const res = await worker.fetch(new Request(ORIGIN + pathName, init), env, { waitUntil: (p) => p });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { res, text, body: parsed };
};

const spkiFromRaw = (rawB64) => crypto.createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(rawB64, 'base64')]),
  format: 'der',
  type: 'spki',
});
const verifyHex = (pubB64, msg, sigHex) => crypto.verify(null, Buffer.from(msg, 'utf8'), spkiFromRaw(pubB64), Buffer.from(sigHex, 'hex'));

// ── 1. manifest and version ──
await test('manifest: equals registry/server.json, version 60.0.0, name/namespace/remote, description <= 100 chars', () => {
  // v54: registry/server.json is the default entry's manifest plus the entries list; what is published is the manifest alone
  const DEFAULT_MANIFEST = (({ entries, ...rest }) => rest)(SERVER_JSON);
  assert.deepEqual(manifest('60.0.0'), DEFAULT_MANIFEST, 'manifest(60.0.0) is the checked-in registry/server.json minus its v54 entries list');
  assert.equal(Array.isArray(SERVER_JSON.entries), true);
  assert.deepEqual(SERVER_JSON.entries.map((e) => e.entry), ['price-board', 'inference-prices', 'venice-prices', 'antseed-prices', 'llm-prices']);
  assert.deepEqual(REGISTRY_SERVER_JSON, DEFAULT_MANIFEST);
  assert.equal(SERVER_JSON.version, '60.0.0');
  assert.equal(SERVER_JSON.version, PKG.version);
  assert.equal(SERVER_JSON.version, BOARD_VERSION);
  assert.equal(SERVER_JSON.$schema, REGISTRY_SCHEMA);
  assert.equal(SERVER_JSON.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(SERVER_JSON.name, 'dev.workers.automato.app-runway/price-board');
  assert.equal(SERVER_JSON.name, REGISTRY_SERVER_NAME);
  assert.equal(SERVER_JSON.title, 'Inference Price Board');
  assert.ok(SERVER_JSON.description.length <= 100, `description is ${SERVER_JSON.description.length} chars`);
  assert.equal(SERVER_JSON.description, REGISTRY_DESCRIPTION);
  assert.equal(SERVER_JSON.websiteUrl, ORIGIN);
  assert.equal(SERVER_JSON.repository.url, 'https://github.com/automato-live/price-board');
  assert.equal(SERVER_JSON.repository.source, 'github');
  assert.deepEqual(SERVER_JSON.remotes, [{ type: 'streamable-http', url: 'https://app-runway.automato.workers.dev/mcp' }]);
  assert.equal(REGISTRY_DOMAIN, 'app-runway.automato.workers.dev');
  assert.equal(REGISTRY_BASE, 'https://registry.modelcontextprotocol.io');
  assert.equal(REGISTRY_AUTH_PATH, '/v0.1/auth/http');
  assert.equal(REGISTRY_VALIDATE_PATH, '/v0.1/validate');
  assert.equal(REGISTRY_PUBLISH_PATH, '/v0.1/publish');
  assert.equal(REGISTRY_MARKER_PATH, '/.well-known/mcp-registry-auth');
  assert.equal(REGISTRY_TIMEOUT_MS, 20000);
  assert.equal(REGISTRY_PUBLISH_KEEP, 10);
  // manifest(version) follows the argument, so a re-publish of a new version carries that version
  assert.equal(manifest('60.0.0').version, '60.0.0');
  assert.equal(manifest().version, BOARD_VERSION);
});

// ── 2. the keypair: generate once, store base64, idempotent ──
await test('ensureKey: generates ONE Ed25519 pair with WebCrypto, stores base64 pkcs8 + raw 32-byte pub in mcp_registry_key, idempotent', async () => {
  const { db, state } = fakeRegistryDB();
  const env = { DB: db };
  assert.ok(/CREATE TABLE IF NOT EXISTS mcp_registry_key \(id INTEGER PRIMARY KEY CHECK\(id=1\), pkcs8_b64 TEXT NOT NULL, pub_b64 TEXT NOT NULL, created_at TEXT NOT NULL\)/.test(REGISTRY_KEY_DDL));
  assert.ok(/CREATE TABLE IF NOT EXISTS mcp_registry_publish \(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ok INTEGER NOT NULL, steps TEXT NOT NULL\)/.test(REGISTRY_PUBLISH_DDL));
  const k1 = await ensureKey(env);
  assert.equal(k1.created, true);
  assert.equal(isRawEd25519Pubkey(k1.pubkey), true);
  assert.equal(Buffer.from(k1.pubkey, 'base64').length, 32, 'raw 32-byte public key');
  assert.equal(Buffer.from(k1.pkcs8_b64, 'base64').length > 32, true, 'PKCS8 private key stored base64');
  assert.equal(k1.pkcs8_b64, state.key.pkcs8_b64);
  assert.equal(k1.pubkey, state.key.pub_b64);
  assert.match(k1.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(state.keyInserts, 1);
  // the returned object never carries a CryptoKey or a PEM
  assert.equal(typeof k1.pkcs8_b64, 'string');
  // second call reuses the stored key
  const k2 = await ensureKey(env);
  assert.equal(k2.created, false);
  assert.equal(k2.pubkey, k1.pubkey);
  assert.equal(k2.pkcs8_b64, k1.pkcs8_b64);
  assert.equal(state.keyInserts, 1, 'the stored keypair is reused, never regenerated');
});

await test('ensureKey: a v44 key stored in registry_key is migrated into mcp_registry_key, never replaced', async () => {
  const { db, state } = fakeRegistryDB();
  const pair = await crypto.webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const rawPub = Buffer.from(await crypto.webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
  const pkcs8 = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  state.legacy = { pubkey: rawPub, privkey: pkcs8, created_at: '2027-01-01T00:00:00.000Z' };
  const k = await ensureKey({ DB: db });
  assert.equal(k.created, false);
  assert.equal(k.pubkey, rawPub);
  assert.equal(k.pkcs8_b64, pkcs8);
  assert.equal(state.key.pub_b64, rawPub, 'the legacy public key is now in mcp_registry_key');
  assert.equal(state.key.pkcs8_b64, pkcs8);
  assert.equal(state.key.created_at, '2027-01-01T00:00:00.000Z');
  const sig = await signTimestamp(k.pkcs8_b64, '2027-01-02T00:00:00Z');
  assert.equal(verifyHex(rawPub, '2027-01-02T00:00:00Z', sig), true, 'the migrated key signs for the migrated marker');
});

// ── 3. the signature ──
await test('signTimestamp: Ed25519 over the timestamp string alone, lowercase hex (128), verifies against the stored raw pubkey', async () => {
  const { db, state } = fakeRegistryDB();
  const k = await ensureKey({ DB: db });
  const ts = '2027-01-02T05:06:07Z';
  const sig = await signTimestamp(k.pkcs8_b64, ts);
  assert.match(sig, /^[0-9a-f]{128}$/);
  assert.equal(verifyHex(state.key.pub_b64, ts, sig), true);
  assert.equal(verifyHex(state.key.pub_b64, ts + ' ', sig), false, 'the exact timestamp string is what is signed');
  // a domain-prefixed message would not verify: the proof is the timestamp alone
  assert.equal(verifyHex(state.key.pub_b64, `app-runway.automato.workers.dev|${ts}`, sig), false);
  assert.equal(await signTimestamp(k.pkcs8_b64, ts), sig, 'Ed25519 (RFC 8032) is deterministic: the same key and timestamp give the same signature');
});

// ── 4. the well-known marker ──
await test('wellKnownAuth: text/plain marker "v=MCPv1; k=ed25519; p=<pub>\\n", public max-age=300, constant before any key', async () => {
  const MARKER_RE = /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/=]{43}=?\n?$/;
  const { db, state } = fakeRegistryDB();
  // no key yet: the built-in constant
  const r0 = await wellKnownAuth({ DB: db });
  assert.equal(r0.status, 200);
  assert.equal(r0.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r0.headers.get('cache-control'), 'public, max-age=300');
  const t0 = await r0.text();
  assert.equal(t0, MCP_REGISTRY_AUTH_MARKER);
  assert.match(t0, MARKER_RE);
  assert.equal(t0, `v=MCPv1; k=ed25519; p=${MCP_REGISTRY_HTTP_PUBKEY}\n`);
  assert.equal(isRawEd25519Pubkey(MCP_REGISTRY_HTTP_PUBKEY), true);
  // after ensureKey: the stored public key
  const k = await ensureKey({ DB: db });
  const r1 = await wellKnownAuth({ DB: db });
  const t1 = await r1.text();
  assert.equal(t1, `v=MCPv1; k=ed25519; p=${state.key.pub_b64}\n`);
  assert.equal(t1, markerFor(k.pubkey));
  assert.match(t1, MARKER_RE);
  assert.ok(t1.endsWith('\n'), 'trailing newline');
  assert.ok(!t1.includes(k.pkcs8_b64), 'never the private key');
  // a failing D1 read is a 503 with a class-only text body
  const broken = { DB: { prepare() { throw new Error('d1 exploded: secret detail'); } } };
  const r2 = await wellKnownAuth(broken);
  assert.equal(r2.status, 503);
  assert.equal(r2.headers.get('content-type'), 'text/plain; charset=utf-8');
  const t2 = await r2.text();
  assert.equal(t2, 'registry key unavailable\n');
  assert.ok(!t2.includes('exploded') && !t2.includes('secret'), 'class-only, no raw error text');
  // a missing table is "no key yet", not a failure: the constant is served
  const noTable = { DB: { prepare() { throw new Error('D1_ERROR: no such table: mcp_registry_key'); } } };
  const r3 = await wellKnownAuth(noTable);
  assert.equal(r3.status, 200);
  assert.equal(await r3.text(), MCP_REGISTRY_AUTH_MARKER);
  // a table with no row falls back to the constant; a legacy row is served
  state.legacy = { pubkey: MCP_REGISTRY_HTTP_PUBKEY, privkey: 'x', created_at: '2027-01-01T00:00:00.000Z' };
  const empty = fakeRegistryDB();
  assert.equal(await markerText({ DB: empty.db }), MCP_REGISTRY_AUTH_MARKER);
  assert.equal(await markerText({}), MCP_REGISTRY_AUTH_MARKER);
});

await test('formatRegistryTimestamp: RFC3339 UTC, second precision, no fractional seconds', () => {
  const RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
  assert.equal(formatRegistryTimestamp(new Date('2027-01-02T05:06:07.891Z')), '2027-01-02T05:06:07Z');
  assert.match(formatRegistryTimestamp(new Date()), RE);
  assert.ok(!formatRegistryTimestamp(new Date('2027-01-02T05:06:07.891Z')).includes('.'));
  assert.throws(() => formatRegistryTimestamp('not a date'), /invalid date/);
});

// ── 5. publish(): auth -> validate -> publish, rows, class-only errors ──
const okHandlers = () => [
  [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-registry-secret-123456' } }],
  [/\/v0\.1\/validate$/, { status: 200, body: { valid: true, issues: [] } }],
  [/\/v0\.1\/publish$/, { status: 200, body: { server: { id: 'dev.workers.automato.app-runway/price-board', version: '60.0.0' } } }],
];

await test('publish(): signs the timestamp sent, auth -> validate -> publish, stores an ok row, no key or token in the output', async () => {
  const { db, state } = fakeRegistryDB();
  const mf = mockFetch(okHandlers());
  const out = await publish({ DB: db }, { fetchImpl: mf, entry: 'price-board', now: () => new Date('2027-01-02T05:06:07.891Z') });
  assert.equal(out.ok, true);
  assert.equal(out.version, '60.0.0');
  assert.equal(out.name, REGISTRY_SERVER_NAME);
  assert.deepEqual(out.auth, { status: 200, ok: true });
  assert.deepEqual(out.validate, { status: 200, valid: true, issues: [] });
  assert.equal(out.publish.status, 200);
  assert.equal(out.publish.server_id, 'dev.workers.automato.app-runway/price-board');
  assert.equal(out.at, '2027-01-02T05:06:07.891Z');
  assert.equal(mf.calls.length, 3, 'auth, validate, publish');
  assert.deepEqual(mf.calls.map((c) => new URL(c.url).pathname), ['/v0.1/auth/http', '/v0.1/validate', '/v0.1/publish']);
  assert.ok(mf.calls.every((c) => c.hasSignal), 'every registry call carries an AbortSignal timeout');
  // the auth body: domain, RFC3339 timestamp without fractions, hex signature that verifies
  const a = mf.calls[0].body;
  assert.deepEqual(Object.keys(a).sort(), ['domain', 'signed_timestamp', 'timestamp']);
  assert.equal(a.domain, 'app-runway.automato.workers.dev');
  assert.equal(a.timestamp, '2027-01-02T05:06:07Z');
  assert.match(a.signed_timestamp, /^[0-9a-f]{128}$/);
  assert.equal(verifyHex(state.key.pub_b64, a.timestamp, a.signed_timestamp), true);
  // validate and publish carry the manifest and the bearer token
  assert.deepEqual(mf.calls[1].body, manifest('60.0.0'));
  assert.deepEqual(mf.calls[2].body, manifest('60.0.0'));
  assert.equal(mf.calls[1].headers.authorization, 'Bearer tok-registry-secret-123456');
  assert.equal(mf.calls[2].headers.authorization, 'Bearer tok-registry-secret-123456');
  // the row: ok = 1, steps JSON, never the token or the private key
  assert.equal(state.publishes.length, 1);
  assert.equal(state.publishes[0].ok, 1);
  const steps = JSON.parse(state.publishes[0].steps);
  assert.equal(steps.ok, true);
  const allText = JSON.stringify(out) + state.publishes[0].steps;
  assert.ok(!allText.includes('tok-registry-secret-123456'), 'never the token');
  assert.ok(!allText.includes(state.key.pkcs8_b64), 'never the private key');
  // lastPublish reads it back
  const last = await lastPublish({ DB: db });
  assert.equal(last.ok, true);
  assert.equal(last.at, '2027-01-02T05:06:07.891Z');
  assert.equal(last.steps.ok, true);
});

await test('publish(): a failing auth stores ok=0 with a class-only error and no upstream text', async () => {
  const { db, state } = fakeRegistryDB();
  const mf = mockFetch([[/\/v0\.1\/auth\/http$/, { status: 401, body: { error: 'signature invalid: raw upstream sentence' } }]]);
  const out = await publish({ DB: db }, { fetchImpl: mf, entry: 'price-board', now: () => new Date('2027-01-02T06:00:00Z') });
  assert.equal(out.ok, false);
  assert.equal(out.error_class, 'auth');
  assert.equal(out.auth.status, 401);
  assert.equal(out.auth.error_class, 'unauthorized');
  assert.equal(out.validate, null);
  assert.equal(out.publish, null);
  assert.equal(mf.calls.length, 1, 'no validate or publish after a failed auth');
  assert.equal(state.publishes.length, 1);
  assert.equal(state.publishes[0].ok, 0);
  const blob = JSON.stringify(out) + state.publishes[0].steps;
  assert.ok(!blob.includes('signature invalid'), 'no raw upstream text');
  assert.ok(!blob.includes('raw upstream sentence'));
  assert.equal(registryPublishHttpStatus(out), 502);
});

await test('publish(): a tokenless auth 200, a thrown timeout and a failing publish are class-only; storage is 503', async () => {
  const { db, state } = fakeRegistryDB();
  const noToken = mockFetch([[/\/v0\.1\/auth\/http$/, { status: 200, body: { ok: true } }]]);
  const a = await publish({ DB: db }, { fetchImpl: noToken, entry: 'price-board' });
  assert.equal(a.ok, false);
  assert.equal(a.auth.error_class, 'no_token');
  assert.equal(a.error_class, 'auth');

  const timeoutErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const timedOut = mockFetch([[/\/v0\.1\/auth\/http$/, { throw: timeoutErr }]]);
  const b = await publish({ DB: db }, { fetchImpl: timedOut, entry: 'price-board' });
  assert.equal(b.ok, false);
  assert.equal(b.auth.status, 0);
  assert.equal(b.auth.error_class, 'timeout');
  assert.ok(!JSON.stringify(b).includes('aborted'), 'class-only');

  const pubFail = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-abc-123456' } }],
    [/\/v0\.1\/validate$/, { status: 200, body: { valid: true, issues: [] } }],
    [/\/v0\.1\/publish$/, { status: 409, body: { error: 'version already exists: raw text' } }],
  ]);
  const c = await publish({ DB: db }, { fetchImpl: pubFail, entry: 'price-board' });
  assert.equal(c.ok, false);
  assert.equal(c.error_class, 'publish');
  assert.equal(c.publish.status, 409);
  assert.equal(c.publish.error_class, 'conflict');
  assert.ok(!JSON.stringify(c).includes('raw text'));
  assert.equal(registryPublishHttpStatus(c), 502);

  const noDb = await publish({}, { fetchImpl: mockFetch([]) });
  assert.equal(noDb.ok, false);
  assert.equal(noDb.error_class, 'storage');
  assert.equal(registryPublishHttpStatus(noDb), 503);
  assert.equal(state.publishes.length, 3, 'three attempts recorded, all ok=0');
  assert.deepEqual(state.publishes.map((p) => p.ok), [0, 0, 0]);
});

await test('publish(): validate valid:false stops before publish, its issues are truncated to 200 chars, row ok=0', async () => {
  const { db, state } = fakeRegistryDB();
  const long = 'x'.repeat(500);
  const mf = mockFetch([
    [/\/v0\.1\/auth\/http$/, { status: 200, body: { registry_token: 'tok-validate-123456' } }],
    [/\/v0\.1\/validate$/, { status: 200, body: { valid: false, issues: [{ path: ['remotes', 0], message: long }, 'short issue'] } }],
    [/\/v0\.1\/publish$/, { status: 200, body: {} }],
  ]);
  const out = await publish({ DB: db }, { fetchImpl: mf, entry: 'price-board' });
  assert.equal(out.ok, false);
  assert.equal(out.error_class, 'validate');
  assert.equal(out.validate.valid, false);
  assert.equal(out.validate.issues.length, 2);
  assert.ok(out.validate.issues[0].length <= 200, `issue is ${out.validate.issues[0].length} chars`);
  assert.equal(out.validate.issues[0], 'remotes.0: ' + 'x'.repeat(200 - 'remotes.0: '.length));
  assert.equal(out.validate.issues[1], 'short issue');
  assert.equal(out.publish.skipped, true);
  assert.equal(mf.calls.length, 2, 'no publish after valid:false');
  assert.equal(state.publishes[0].ok, 0);
});

await test('publish(): keeps at most the last 10 rows in mcp_registry_publish', async () => {
  const { db, state } = fakeRegistryDB();
  for (let i = 0; i < 12; i++) {
    const out = await publish({ DB: db }, { fetchImpl: mockFetch(okHandlers()), entry: 'price-board', now: () => new Date(Date.UTC(2027, 0, 2, 0, 0, i)) });
    assert.equal(out.ok, true);
  }
  assert.equal(state.publishes.length, 10);
  const last = await lastPublish({ DB: db });
  assert.equal(last.at, '2027-01-02T00:00:11.000Z');
});

await test('helpers: errorClass, extractRegistryToken, isRawEd25519Pubkey, registryPublishHttpStatus', () => {
  assert.equal(errorClass(400), 'bad_request');
  assert.equal(errorClass(401), 'unauthorized');
  assert.equal(errorClass(403), 'unauthorized');
  assert.equal(errorClass(404), 'not_found');
  assert.equal(errorClass(422), 'unprocessable');
  assert.equal(errorClass(429), 'rate_limited');
  assert.equal(errorClass(503), 'upstream_error');
  assert.equal(errorClass(0), 'network_error');
  assert.equal(errorClass({ name: 'TimeoutError', message: 'x' }), 'timeout');
  assert.equal(errorClass(new Error('fetch failed')), 'network_error');
  assert.equal(errorClass(new Error('something odd: raw')), 'request_failed');
  assert.equal(extractRegistryToken({ registry_token: 'a' }), 'a');
  assert.equal(extractRegistryToken({ token: 'b' }), 'b');
  assert.equal(extractRegistryToken({ access_token: 'c' }), 'c');
  assert.equal(extractRegistryToken({ data: { registry_token: 'd' } }), 'd');
  assert.equal(extractRegistryToken({}), null);
  assert.equal(isRawEd25519Pubkey(MCP_REGISTRY_HTTP_PUBKEY), true);
  assert.equal(isRawEd25519Pubkey('not base64!'), false);
  assert.equal(isRawEd25519Pubkey(''), false);
  assert.equal(registryPublishHttpStatus({ ok: true }), 200);
  assert.equal(registryPublishHttpStatus({ ok: false, error_class: 'storage' }), 503);
  assert.equal(registryPublishHttpStatus({ ok: false, error_class: 'auth' }), 502);
});

// ── 6. routes ──
await test('worker: GET /.well-known/mcp-registry-auth is handled first, public max-age=300, 405 on POST, 204 on OPTIONS, 503 on a broken D1', async () => {
  const { db, state } = fakeRegistryDB();
  const worker = await freshWorker('marker');
  const env = { DB: db };
  const r = await call(worker, env, '/.well-known/mcp-registry-auth');
  assert.equal(r.res.status, 200);
  assert.equal(r.res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(r.res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(r.text, MCP_REGISTRY_AUTH_MARKER);
  assert.match(r.text, /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/=]{43}=?\n?$/);
  // after the key exists, the marker is the stored public key
  const k = await ensureKey(env);
  const r2 = await call(worker, env, '/.well-known/mcp-registry-auth');
  assert.equal(r2.text, `v=MCPv1; k=ed25519; p=${state.key.pub_b64}\n`);
  assert.equal(r2.text, markerFor(k.pubkey));
  // methods
  const post = await call(worker, env, '/.well-known/mcp-registry-auth', 'POST');
  assert.equal(post.res.status, 405);
  const opt = await call(worker, env, '/.well-known/mcp-registry-auth', 'OPTIONS');
  assert.equal(opt.res.status, 204);
  // a broken D1 is 503 class-only text, not the board's HTML page
  const broken = await call(worker, { DB: { prepare() { throw new Error('d1 exploded: raw detail'); } } }, '/.well-known/mcp-registry-auth');
  assert.equal(broken.res.status, 503);
  assert.equal(broken.text, 'registry key unavailable\n');
  assert.ok(!broken.text.includes('exploded'));
  // the route is wired ahead of every other route in routeRequest
  const routeSrc = WORKER_SRC.slice(WORKER_SRC.indexOf('async function routeRequest'));
  const iMarker = routeSrc.indexOf("if (p === '/.well-known/mcp-registry-auth' || p === '/.well-known/mcp-registry-auth/')");
  const iMcp = routeSrc.indexOf("if (p === '/mcp' || p === '/mcp/')");
  assert.ok(iMarker > 0 && iMcp > 0 && iMarker < iMcp, 'the marker route is handled before /mcp and every other route');
  assert.ok(WORKER_SRC.includes('return await wellKnownAuth(env);'));
});

await test('worker: GET /api/registry/status — listing metadata, never the private key; last_publish after a publish', async () => {
  const { db, state } = fakeRegistryDB();
  const worker = await freshWorker('status');
  const env = { DB: db };
  const k = await ensureKey(env);
  const r = await call(worker, env, '/api/registry/status');
  assert.equal(r.res.status, 200);
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
  assert.equal(r.body.ok, true);
  assert.equal(r.body.version, '60.0.0');
  assert.equal(r.body.namespace, 'dev.workers.automato.app-runway');
  assert.equal(r.body.default_entry, 'price-board');
  assert.deepEqual(r.body.entries.map((e) => e.entry), ['price-board', 'inference-prices', 'venice-prices', 'antseed-prices', 'llm-prices']);
  assert.equal(r.body.auth_domain, REGISTRY_DOMAIN);
  assert.equal(r.body.auth_url, `${ORIGIN}/.well-known/mcp-registry-auth`);
  assert.equal(r.body.public_key_b64, state.key.pub_b64);
  assert.equal(r.body.key_source, 'd1');
  assert.equal(r.body.auth_record, `v=MCPv1; k=ed25519; p=${state.key.pub_b64}\n`);
  assert.equal(r.body.key_created_at, state.key.created_at);
  assert.deepEqual(r.body.manifest, manifest('60.0.0'));
  assert.equal(r.body.last_publish, null);
  const blob = JSON.stringify(r.body);
  assert.ok(!blob.includes(state.key.pkcs8_b64), 'never the private key');
  assert.ok(!/pkcs8/i.test(blob), 'no private key field in the response');
  assert.ok(!blob.includes(k.pkcs8_b64));
  // after a publish the status shows the last attempt
  const mf = mockFetch(okHandlers());
  globalThis.fetch = mf;
  const pub = await call(worker, env, '/api/registry/publish', 'POST');
  assert.equal(pub.res.status, 200);
  assert.equal(pub.body.ok, true);
  assert.equal(pub.body.ok, true);
  const r2 = await call(worker, env, '/api/registry/status');
  assert.equal(r2.body.last_publish.ok, true);
  assert.equal(r2.body.last_publish.at, pub.body.at);
  assert.equal(r2.body.last_publish.steps.ok, true);
  assert.ok(!JSON.stringify(r2.body).includes('tok-registry-secret-123456'), 'the token is never stored or served');
  // methods
  assert.equal((await call(worker, env, '/api/registry/status', 'POST')).res.status, 405);
  assert.equal((await call(worker, env, '/api/registry/status', 'OPTIONS')).res.status, 204);
});

await test('worker: POST /api/registry/publish publishes (200), answers 405 on GET, and a second call in flight does not double-run', async () => {
  const { db, state } = fakeRegistryDB();
  const worker = await freshWorker('publish');
  const env = { DB: db };
  assert.equal((await call(worker, env, '/api/registry/publish', 'GET')).res.status, 405);
  assert.equal((await call(worker, env, '/api/registry/publish', 'OPTIONS')).res.status, 204);
  // a slow registry: both calls overlap, fetch must be called 3 times total (auth, validate, publish)
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = [];
  const slow = async (url, init = {}) => {
    calls.push(String(url));
    await gate;
    const u = String(url);
    if (/\/v0\.1\/auth\/http$/.test(u)) return new Response(JSON.stringify({ registry_token: 'tok-slow-123456' }), { status: 200 });
    if (/\/v0\.1\/validate$/.test(u)) return new Response(JSON.stringify({ valid: true, issues: [] }), { status: 200 });
    if (/\/v0\.1\/publish$/.test(u)) return new Response(JSON.stringify({ server: { id: REGISTRY_SERVER_NAME } }), { status: 200 });
    return new Response('not stubbed', { status: 404 });
  };
  globalThis.fetch = slow;
  const ONE = JSON.stringify({ entry: 'price-board' });
  const p1 = call(worker, env, '/api/registry/publish', 'POST', ONE);
  const p2 = call(worker, env, '/api/registry/publish', 'POST', ONE);
  await new Promise((r) => setTimeout(r, 20));
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.res.status, 200);
  assert.equal(b.res.status, 200);
  assert.equal(a.body.ok, true);
  assert.equal(b.body.ok, true);
  assert.equal(calls.length, 3, 'one auth, one validate, one publish: no double-run');
  assert.equal(state.publishes.length, 1, 'one attempt recorded');
  assert.equal(a.body.publish.server_id, REGISTRY_SERVER_NAME);
  // the /registry/publish alias answers the same way, a fresh run after the first finished
  globalThis.fetch = mockFetch(okHandlers());
  const alias = await call(worker, env, '/registry/publish', 'POST', ONE);
  assert.equal(alias.res.status, 200);
  assert.equal(alias.body.ok, true);
  assert.equal(state.publishes.length, 2);
  // a failing publish answers 502 with the structured body
  globalThis.fetch = mockFetch([[/\/v0\.1\/auth\/http$/, { status: 401, body: { error: 'nope' } }]]);
  const bad = await call(worker, env, '/api/registry/publish', 'POST', ONE);
  assert.equal(bad.res.status, 502);
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.error_class, 'auth');
  assert.equal(state.publishes[state.publishes.length - 1].ok, 0);
});

await test('worker: status and publish are wired in the endpoint list and the 404 list', () => {
  assert.ok(WORKER_SRC.includes("if (p === '/api/registry/status' || p === '/api/registry/status/')"));
  assert.ok(WORKER_SRC.includes("if (p === '/api/registry/publish' || p === '/api/registry/publish/' || p === '/registry/publish' || p === '/registry/publish/')"));
  assert.ok(WORKER_SRC.includes("'/.well-known/mcp-registry-auth', '/api/registry/status'"), 'the 404 endpoint list names the marker and the status route');
  assert.ok(WORKER_SRC.includes('let registryPublishInFlight = null;'), 'the module-level in-flight guard exists');
});

// ── 7. docs wiring ──
await test('docs wiring: version 60.0.0 in package.json / BOARD_VERSION / server card / registry manifest; llms.txt, /api-docs and the /mcp page name the registry listing and the marker', () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.ok(PKG.description.startsWith('v60'), 'package.json describes v54');
  assert.ok(PKG.scripts.test.includes('test/v53.test.mjs'), 'npm test runs test/v53.test.mjs');
  const llms = llmsTxt({ origin: ORIGIN, fetchedAt: '2027-01-02T06:00:00.000Z' });
  assert.ok(llms.includes('OFFICIAL MCP REGISTRY'), 'llms.txt names the Official MCP Registry listing');
  assert.ok(llms.includes(REGISTRY_SERVER_NAME), 'llms.txt names the namespace');
  assert.ok(llms.includes('/.well-known/mcp-registry-auth'), 'llms.txt names the auth marker');
  assert.ok(llms.includes('/api/registry/status'), 'llms.txt names the status endpoint');
  assert.ok(llms.includes('/api/registry/publish'), 'llms.txt names the publish endpoint');
  assert.ok(llms.includes('v53'), 'llms.txt carries the v53 bullet');
  assert.ok(SITE_PAGES_SRC.includes('GET /.well-known/mcp-registry-auth'), '/api-docs lists the marker');
  assert.ok(SITE_PAGES_SRC.includes('GET /api/registry/status'), '/api-docs lists the status endpoint');
  assert.ok(SITE_PAGES_SRC.includes('POST /api/registry/publish'), '/api-docs lists the publish endpoint');
  assert.ok(SITE_PAGES_SRC.includes('v53:'), '/api-docs carries v53 lines');
  const page = mcpDescriptionHtml(ORIGIN, { examples: null, fetchedAt: null });
  assert.ok(page.includes('Official MCP Registry'), 'the /mcp install page names the registry listing');
  assert.ok(page.includes('/.well-known/mcp-registry-auth'), 'the /mcp install page names the marker');
  assert.ok(page.includes('/api/registry/status'), 'the /mcp install page names the status route');
  assert.ok(page.includes(REGISTRY_SERVER_NAME), 'the /mcp install page names the namespace');
  const desc = mcpDescription(ORIGIN);
  assert.equal(desc.registry.name, REGISTRY_SERVER_NAME);
  assert.equal(desc.registry.auth_marker, `${ORIGIN}/.well-known/mcp-registry-auth`);
  assert.equal(desc.registry.status, `${ORIGIN}/api/registry/status`);
  assert.equal(desc.registry.manifest_version, '60.0.0');
  assert.ok(MCP_SRC.includes('registry: {'), 'the MCP description carries the registry block');
});

console.log(`\nv53: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
