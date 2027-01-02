// test/v60.test.mjs — v60: the Official MCP Registry entries under SEARCHABLE NAMES.
//
// registry.modelcontextprotocol.io's server search matches the server NAME substring only (v54's
// finding: ?search=inference-prices and ?search=app-runway found the board, ?search="inference
// prices" with a space, ?search=venice and ?search=antseed did not). v60 adds three entries whose
// server names carry the words people actually type, on top of price-board and inference-prices:
//
//   1. entries: REGISTRY_ENTRIES has FIVE entries in publish order — price-board, inference-prices,
//      venice-prices (title "Venice Inference Prices"), antseed-prices (title "AntSeed Seller
//      Prices"), llm-prices (title "LLM Inference Prices"); every name is
//      dev.workers.automato.app-runway/<entry>, lowercase, unique; every description is <= 100
//      chars (the registry schema's cap) and names Venice, OpenRouter, AntSeed, Surplus, DeepInfra
//      and the /mcp endpoint; the three new titles/descriptions are as specified above.
//   2. manifests: every one of the five manifests validates against the registry server schema's
//      required fields (name, description <= 100, version semver == BOARD_VERSION 60.0.0, https
//      websiteUrl, repository {url, source:'github'}, remotes [{type:'streamable-http', url:
//      <origin>/mcp}]); the published body never carries `entry` or `entries`.
//   3. search: for each term a stranger types — venue or "prices", "llm" — a case-insensitive
//      substring match on a server name finds one of the five entries: "venice" -> venice-prices,
//      "antseed" -> antseed-prices, "llm" / "llm prices" -> llm-prices, "inference-prices" ->
//      inference-prices, "price-board" -> price-board, "prices" -> four entries.
//   4. publish-all default: publish() with no entry publishes ALL FIVE in sequence (3 upstream
//      calls each: auth, validate, publish = 15), posts each manifest (name + title + version
//      60.0.0), records one row per entry in mcp_registry_publish and one upsert per entry in
//      mcp_registry_entries, and a single entry ({"entry":"venice-prices"}) publishes just it.
//   5. /api/registry/status lists all five entries, each with its manifest at 60.0.0; the server
//      card (mcpDescription().registry.entries) lists all five; docs wiring: llms.txt, /api-docs
//      and the /mcp page name the new entries; version 60.0.0 in package.json, BOARD_VERSION,
//      PREMIUM_VERSION, REGISTRY_SERVER_JSON and registry/server.json; registry/server.json's
//      entries list holds all five; npm test runs this file.
//
// Storage and fetch are mocked; no network and no real D1.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOARD_VERSION, mcpServerCardV1, mcpDescription, mcpDescriptionHtml,
} from '../worker/mcp.js';
import { PREMIUM_VERSION } from '../worker/premium.js';
import {
  REGISTRY_NAMESPACE, REGISTRY_SERVER_NAME, REGISTRY_INFERENCE_PRICES_NAME,
  REGISTRY_VENICE_PRICES_NAME, REGISTRY_VENICE_PRICES_TITLE, REGISTRY_VENICE_PRICES_DESCRIPTION,
  REGISTRY_ANTSEED_PRICES_NAME, REGISTRY_ANTSEED_PRICES_TITLE, REGISTRY_ANTSEED_PRICES_DESCRIPTION,
  REGISTRY_LLM_PRICES_NAME, REGISTRY_LLM_PRICES_TITLE, REGISTRY_LLM_PRICES_DESCRIPTION,
  REGISTRY_ENTRIES, REGISTRY_ENTRY_NAMES, REGISTRY_DEFAULT_ENTRY, REGISTRY_SCHEMA,
  registryEntry, normalizeEntryArg, manifest, registryEntries, registryServerJson,
  REGISTRY_SERVER_JSON, publish, registryStatus, registryPublishHttpStatus,
} from '../worker/registry.js';
import { llmsTxt } from '../worker/lib.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SERVER_JSON = JSON.parse(fs.readFileSync(path.join(root, 'registry/server.json'), 'utf8'));
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker', 'site-pages.js'), 'utf8');
const ORIGIN = 'https://app-runway.automato.workers.dev';
const FIVE = ['price-board', 'inference-prices', 'venice-prices', 'antseed-prices', 'llm-prices'];
const VENUES = ['Venice', 'OpenRouter', 'AntSeed', 'Surplus', 'DeepInfra'];

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── an in-memory D1 with the SQL worker/registry.js runs (key, publish rows, per-entry state) ──
function fakeRegistryDB() {
  const state = { key: null, publishes: [], entries: {}, entryUpserts: 0 };
  const db = {
    prepare(sql) {
      let args = [];
      const s = {
        bind(...a) { args = a; return s; },
        async first() {
          if (/SELECT pkcs8_b64, pub_b64, created_at FROM mcp_registry_key WHERE id = 1/.test(sql)) return state.key ? { ...state.key } : null;
          if (/SELECT pub_b64, created_at FROM mcp_registry_key WHERE id = 1/.test(sql)) return state.key ? { pub_b64: state.key.pub_b64, created_at: state.key.created_at } : null;
          if (/SELECT entry, name, version, ok, at, published_at, server_id, error_class FROM mcp_registry_entries WHERE entry = \?/.test(sql)) {
            return state.entries[args[0]] ? { ...state.entries[args[0]] } : null;
          }
          if (/SELECT at, ok, steps FROM mcp_registry_publish ORDER BY id DESC LIMIT 1/.test(sql)) {
            const last = state.publishes[state.publishes.length - 1];
            return last ? { at: last.at, ok: last.ok, steps: last.steps } : null;
          }
          return null;
        },
        async run() {
          if (/CREATE TABLE IF NOT EXISTS mcp_registry_key/.test(sql)) return { success: true };
          if (/CREATE TABLE IF NOT EXISTS mcp_registry_publish/.test(sql)) return { success: true };
          if (/CREATE TABLE IF NOT EXISTS mcp_registry_entries/.test(sql)) return { success: true };
          if (/INSERT OR IGNORE INTO mcp_registry_key \(id, pkcs8_b64, pub_b64, created_at\) VALUES \(1, \?, \?, \?\)/.test(sql)) {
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
          if (/INSERT INTO mcp_registry_entries/.test(sql)) {
            state.entryUpserts++;
            const [entry, name, version, ok, at, published_at, server_id, error_class] = args;
            state.entries[entry] = { entry, name, version, ok, at, published_at, server_id, error_class };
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

function registryStub() {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), path: new URL(String(url)).pathname, body, headers: init.headers ?? {} });
    if (/\/v0\.1\/auth\/http$/.test(String(url))) return new Response(JSON.stringify({ registry_token: 'tok-registry-secret-123456' }), { status: 200 });
    if (/\/v0\.1\/validate$/.test(String(url))) return new Response(JSON.stringify({ valid: true, issues: [] }), { status: 200 });
    if (/\/v0\.1\/publish$/.test(String(url))) {
      return new Response(JSON.stringify({ server: { id: body?.name, name: body?.name, version: body?.version, publishedAt: '2027-01-02T07:00:00.123Z' } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

const freshWorker = async (tag) => (await import(`../worker/index.js?t=v60-${tag}`)).default;
const call = async (worker, env, pathName, method = 'GET', body = undefined) => {
  const init = { method };
  if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers = { 'content-type': 'application/json' }; }
  const res = await worker.fetch(new Request(ORIGIN + pathName, init), env, { waitUntil: (p) => p });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { res, text, body: parsed };
};

// ── 1. the five entries ──
await test('entries: five named entries in publish order — price-board, inference-prices, venice-prices, antseed-prices, llm-prices — new names are server names under the namespace', () => {
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.deepEqual(REGISTRY_ENTRY_NAMES, FIVE);
  assert.deepEqual(REGISTRY_ENTRIES.map((e) => e.entry), FIVE);
  assert.equal(REGISTRY_DEFAULT_ENTRY, 'price-board');
  assert.equal(REGISTRY_SERVER_NAME, 'dev.workers.automato.app-runway/price-board');
  assert.equal(REGISTRY_INFERENCE_PRICES_NAME, 'dev.workers.automato.app-runway/inference-prices');
  assert.equal(REGISTRY_VENICE_PRICES_NAME, 'dev.workers.automato.app-runway/venice-prices');
  assert.equal(REGISTRY_ANTSEED_PRICES_NAME, 'dev.workers.automato.app-runway/antseed-prices');
  assert.equal(REGISTRY_LLM_PRICES_NAME, 'dev.workers.automato.app-runway/llm-prices');
  // titles
  assert.equal(REGISTRY_VENICE_PRICES_TITLE, 'Venice Inference Prices');
  assert.equal(REGISTRY_ANTSEED_PRICES_TITLE, 'AntSeed Seller Prices');
  assert.equal(REGISTRY_LLM_PRICES_TITLE, 'LLM Inference Prices');
  const byEntry = Object.fromEntries(REGISTRY_ENTRIES.map((e) => [e.entry, e]));
  assert.equal(byEntry['venice-prices'].title, 'Venice Inference Prices');
  assert.equal(byEntry['antseed-prices'].title, 'AntSeed Seller Prices');
  assert.equal(byEntry['llm-prices'].title, 'LLM Inference Prices');
  assert.equal(byEntry['venice-prices'].description, REGISTRY_VENICE_PRICES_DESCRIPTION);
  assert.equal(byEntry['antseed-prices'].description, REGISTRY_ANTSEED_PRICES_DESCRIPTION);
  assert.equal(byEntry['llm-prices'].description, REGISTRY_LLM_PRICES_DESCRIPTION);
  // the first two entries are unchanged from v54
  assert.equal(byEntry['price-board'].title, 'Inference Price Board');
  assert.equal(byEntry['inference-prices'].title, 'Inference Prices');
  // names: unique, one slash, the namespace prefix, lowercase registry-safe characters
  const names = REGISTRY_ENTRIES.map((e) => e.name);
  assert.equal(new Set(names).size, 5, 'five distinct server names');
  for (const e of REGISTRY_ENTRIES) {
    assert.equal(e.name, `${REGISTRY_NAMESPACE}/${e.entry}`);
    assert.equal(e.name.split('/').length, 2, `${e.entry} has exactly one slash`);
    assert.match(e.name, /^dev\.workers\.automato\.app-runway\/[a-z0-9][a-z0-9-]*$/, `${e.entry} name is registry-safe`);
    assert.equal(e.name, e.name.toLowerCase());
    assert.ok(e.title.length > 0 && e.title.length <= 100, `${e.entry} title is ${e.title.length} chars`);
    assert.ok(e.description.length > 0 && e.description.length <= 100, `${e.entry} description is ${e.description.length} chars`);
  }
  // every description carries the five venues' names; the three new ones also say prices and name
  // the /mcp endpoint (the first two are the v54 entries, kept unchanged)
  for (const e of REGISTRY_ENTRIES) {
    for (const v of VENUES) assert.ok(e.description.includes(v), `${e.entry} description names ${v}`);
    assert.ok(/prices/i.test(e.description), `${e.entry} description says prices`);
  }
  for (const n of ['venice-prices', 'antseed-prices', 'llm-prices']) {
    const d = byEntry[n].description;
    assert.ok(d.includes('/mcp'), `${n} description names the /mcp endpoint`);
    assert.ok(d.includes('Venice') && d.includes('OpenRouter') && d.includes('AntSeed') && d.includes('Surplus') && d.includes('DeepInfra'), `${n} description names all five venues`);
  }
  // registryEntry accepts the short name and the full name for the three new entries
  for (const n of ['venice-prices', 'antseed-prices', 'llm-prices']) {
    assert.equal(registryEntry(n).entry, n);
    assert.equal(registryEntry(`${REGISTRY_NAMESPACE}/${n}`).entry, n);
  }
  assert.equal(registryEntry('venice'), null, 'the bare venue word is not an entry name');
});

// ── 2. manifests validate ──
await test('manifests: all five validate against the registry server schema fields at version 60.0.0 and point at the same /mcp remote', () => {
  const SEMVER = /^\d+\.\d+\.\d+$/;
  const LABEL = /^[\x20-\x7E]{1,100}$/;
  for (const e of REGISTRY_ENTRIES) {
    const m = manifest('60.0.0', e.entry);
    assert.equal(m.$schema, REGISTRY_SCHEMA);
    assert.equal(m.name, e.name);
    assert.equal(m.title, e.title);
    assert.equal(m.description, e.description);
    assert.ok(m.description.length <= 100, `${e.entry} description length ${m.description.length}`);
    assert.ok(LABEL.test(m.title), `${e.entry} title is printable ASCII <= 100`);
    assert.equal(m.version, '60.0.0');
    assert.match(m.version, SEMVER);
    assert.equal(m.websiteUrl, ORIGIN);
    assert.ok(/^https:\/\//.test(m.websiteUrl));
    assert.deepEqual(m.repository, { url: 'https://github.com/automato-live/price-board', source: 'github' });
    assert.deepEqual(m.remotes, [{ type: 'streamable-http', url: `${ORIGIN}/mcp` }]);
    assert.equal('entry' in m, false, 'the published body carries no entry key');
    assert.equal('entries' in m, false, 'the published body carries no entries list');
    assert.deepEqual(Object.keys(m).sort(), ['$schema', 'description', 'name', 'remotes', 'repository', 'title', 'version', 'websiteUrl'].sort());
    // the manifest follows the version argument (a re-publish carries the current version)
    assert.equal(manifest(BOARD_VERSION, e.entry).version, BOARD_VERSION);
  }
  const all = registryEntries('60.0.0');
  assert.deepEqual(all.map((e) => e.entry), FIVE);
  assert.deepEqual(all.map((e) => e.manifest.name), REGISTRY_ENTRIES.map((e) => e.name));
  assert.equal(registryEntries().length, 5);
  assert.throws(() => manifest('60.0.0', 'nope'), /unknown registry entry/);
});

// ── 3. the search surface: what a stranger types finds one of the five names ──
await test('search: the server-name substring search people actually type finds the board — venice, antseed, llm prices, inference prices, price-board, prices', () => {
  const find = (q) => REGISTRY_ENTRIES.map((e) => e.name).filter((n) => n.toLowerCase().includes(String(q).toLowerCase()));
  // single words a stranger types (the v54 finding: the registry matches the server NAME only)
  assert.deepEqual(find('venice'), [REGISTRY_VENICE_PRICES_NAME]);
  assert.deepEqual(find('antseed'), [REGISTRY_ANTSEED_PRICES_NAME]);
  assert.deepEqual(find('llm'), [REGISTRY_LLM_PRICES_NAME]);
  assert.deepEqual(find('llm prices'), [], 'a space never matches a hyphenated name; the bare word llm does');
  assert.deepEqual(find('llm-prices'), [REGISTRY_LLM_PRICES_NAME]);
  assert.deepEqual(find('venice-prices'), [REGISTRY_VENICE_PRICES_NAME]);
  assert.deepEqual(find('antseed-prices'), [REGISTRY_ANTSEED_PRICES_NAME]);
  assert.deepEqual(find('inference-prices'), [REGISTRY_INFERENCE_PRICES_NAME]);
  assert.deepEqual(find('price-board'), [REGISTRY_SERVER_NAME]);
  // the words the old single entry was searched by still find it
  assert.ok(find('app-runway').length === 5, 'the namespace finds every entry');
  assert.ok(find('prices').length >= 4, 'prices matches the price-carrying names');
  assert.deepEqual(find('inference'), [REGISTRY_INFERENCE_PRICES_NAME], 'inference matches inference-prices');
  // case-insensitive, like the registry's search
  assert.deepEqual(find('VENICE'), [REGISTRY_VENICE_PRICES_NAME]);
  // a stranger typo / unrelated word matches nothing (no false hope)
  assert.deepEqual(find('veniece'), []);
  // the new names are the leading match for each of their venue words
  for (const [q, expected] of [['venice', REGISTRY_VENICE_PRICES_NAME], ['antseed', REGISTRY_ANTSEED_PRICES_NAME], ['llm', REGISTRY_LLM_PRICES_NAME]]) {
    assert.equal(find(q)[0], expected, `${q} leads with its own entry`);
  }
});

// ── 4. publish: all five by default, one by name ──
await test('publish(): default runs ALL FIVE entries in sequence (15 upstream calls), each manifest posted at 60.0.0, one row + one entry upsert per entry', async () => {
  const { db, state } = fakeRegistryDB();
  const stub = registryStub();
  const out = await publish({ DB: db }, { fetchImpl: stub, now: () => new Date('2027-01-02T09:00:00.000Z') });
  assert.equal(out.ok, true);
  assert.equal(out.version, '60.0.0');
  assert.equal(out.published, 5);
  assert.equal(out.failed, 0);
  assert.equal(out.name, null);
  assert.deepEqual(out.entries.map((e) => e.entry), FIVE);
  assert.equal(stub.calls.length, 15, 'auth, validate, publish for each of the five entries');
  assert.deepEqual(stub.calls.map((c) => c.path), REGISTRY_ENTRIES.flatMap(() => ['/v0.1/auth/http', '/v0.1/validate', '/v0.1/publish']));
  // each entry's published body is its own manifest at 60.0.0
  for (let i = 0; i < 5; i++) {
    const e = REGISTRY_ENTRIES[i];
    const published = stub.calls[i * 3 + 2].body;
    assert.deepEqual(published, manifest('60.0.0', e.entry));
    assert.equal(published.name, e.name);
    assert.equal(published.title, e.title);
    assert.equal(published.version, '60.0.0');
    assert.equal(stub.calls[i * 3].headers.authorization, undefined, 'auth/http carries no bearer');
    assert.equal(stub.calls[i * 3 + 1].headers.authorization, 'Bearer tok-registry-secret-123456');
    assert.equal(stub.calls[i * 3 + 2].headers.authorization, 'Bearer tok-registry-secret-123456');
  }
  // the three new entries were published with their new titles
  const publishedNames = stub.calls.filter((c) => c.path === '/v0.1/publish').map((c) => c.body.name);
  assert.deepEqual(publishedNames, REGISTRY_ENTRIES.map((e) => e.name));
  assert.ok(publishedNames.includes(REGISTRY_VENICE_PRICES_NAME));
  assert.ok(publishedNames.includes(REGISTRY_ANTSEED_PRICES_NAME));
  assert.ok(publishedNames.includes(REGISTRY_LLM_PRICES_NAME));
  // one row per entry in mcp_registry_publish, one upsert per entry in mcp_registry_entries
  assert.equal(state.publishes.length, 5);
  assert.deepEqual(state.publishes.map((p) => p.ok), [1, 1, 1, 1, 1]);
  assert.deepEqual(state.publishes.map((p) => JSON.parse(p.steps).entry), FIVE);
  assert.equal(state.entryUpserts, 5);
  assert.deepEqual(Object.keys(state.entries).sort(), FIVE.slice().sort());
  for (const e of REGISTRY_ENTRIES) {
    assert.equal(state.entries[e.entry].ok, 1);
    assert.equal(state.entries[e.entry].name, e.name);
    assert.equal(state.entries[e.entry].version, '60.0.0');
  }
  // never the token, never the private key
  const blob = JSON.stringify(out) + state.publishes.map((p) => p.steps).join('') + JSON.stringify(state.entries);
  assert.ok(!blob.includes('tok-registry-secret-123456'), 'never the token');
  assert.ok(!blob.includes(state.key.pkcs8_b64), 'never the private key');
});

await test('publish({entry}): one of the new names publishes just it (3 calls, 1 row); normalizeEntryArg takes all five', async () => {
  const { db, state } = fakeRegistryDB();
  for (const n of ['venice-prices', 'antseed-prices', 'llm-prices']) {
    const stub = registryStub();
    const out = await publish({ DB: db }, { fetchImpl: stub, entry: n, now: () => new Date('2027-01-02T09:10:00.000Z') });
    assert.equal(out.ok, true, `${n} ok`);
    assert.equal(out.published, 1);
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0].entry, n);
    assert.equal(out.name, `${REGISTRY_NAMESPACE}/${n}`, 'top-level name mirrors the single entry');
    assert.equal(stub.calls.length, 3, `${n}: auth, validate, publish`);
    assert.equal(stub.calls.filter((c) => c.path === '/v0.1/publish')[0].body.name, `${REGISTRY_NAMESPACE}/${n}`);
  }
  assert.equal(state.publishes.length, 3, 'one row per single-entry publish');
  assert.deepEqual(Object.keys(state.entries).sort(), ['antseed-prices', 'llm-prices', 'venice-prices']);
  // normalizeEntryArg: a subset keeps registry order, unknown is unknown_entry
  assert.deepEqual(normalizeEntryArg('venice-prices'), { entries: ['venice-prices'], error: null });
  assert.deepEqual(normalizeEntryArg(REGISTRY_LLM_PRICES_NAME), { entries: ['llm-prices'], error: null });
  assert.deepEqual(normalizeEntryArg(['llm-prices', 'venice-prices', 'price-board']), { entries: ['price-board', 'venice-prices', 'llm-prices'], error: null });
  assert.deepEqual(normalizeEntryArg(['venice-prices', 'antseed-prices']), { entries: ['venice-prices', 'antseed-prices'], error: null });
  assert.deepEqual(normalizeEntryArg(null), { entries: FIVE, error: null });
  assert.deepEqual(normalizeEntryArg('all'), { entries: FIVE, error: null });
  assert.deepEqual(normalizeEntryArg(['venice']), { entries: [], error: 'unknown_entry' });
  assert.equal(registryPublishHttpStatus({ ok: false, error_class: 'unknown_entry' }), 400);
});

// ── 5. status route, server card, docs wiring ──
await test('worker: GET /api/registry/status lists all five entries with their manifests at 60.0.0; POST /api/registry/publish {"entry":"venice-prices"} publishes just that one', async () => {
  const { db, state } = fakeRegistryDB();
  const worker = await freshWorker('status-five');
  const env = { DB: db };
  const r0 = await call(worker, env, '/api/registry/status');
  assert.equal(r0.res.status, 200);
  assert.equal(r0.body.ok, true);
  assert.equal(r0.body.version, '60.0.0');
  assert.equal(r0.body.namespace, REGISTRY_NAMESPACE);
  assert.equal(r0.body.default_entry, 'price-board');
  assert.deepEqual(r0.body.entries.map((e) => e.entry), FIVE);
  assert.deepEqual(r0.body.entries.map((e) => e.name), REGISTRY_ENTRIES.map((e) => e.name));
  for (const e of r0.body.entries) {
    assert.deepEqual(e.manifest, manifest('60.0.0', e.entry));
    assert.equal(e.last_publish, null);
  }
  // publish just the venice entry through the route
  const stub = registryStub();
  globalThis.fetch = stub;
  const pub = await call(worker, env, '/api/registry/publish', 'POST', { entry: 'venice-prices' });
  assert.equal(pub.res.status, 200);
  assert.equal(pub.body.ok, true);
  assert.equal(pub.body.published, 1);
  assert.equal(stub.calls.length, 3);
  assert.equal(stub.calls[2].body.name, REGISTRY_VENICE_PRICES_NAME);
  const r1 = await call(worker, env, '/api/registry/status');
  assert.equal(r1.body.entries_published, 1);
  const byEntry = Object.fromEntries(r1.body.entries.map((e) => [e.entry, e]));
  assert.equal(byEntry['venice-prices'].last_publish.ok, true);
  assert.equal(byEntry['venice-prices'].last_publish.name, REGISTRY_VENICE_PRICES_NAME);
  assert.equal(byEntry['antseed-prices'].last_publish, null);
  assert.equal(byEntry['llm-prices'].last_publish, null);
  // an unknown entry is still 400 unknown_entry and lists all five valid names
  const stub0 = registryStub();
  globalThis.fetch = stub0;
  const bad = await call(worker, env, '/api/registry/publish', 'POST', { entry: 'venice' });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.body.error_class, 'unknown_entry');
  assert.deepEqual(bad.body.valid_entries, FIVE);
  assert.equal(stub0.calls.length, 0);
  // never the private key
  const blob = JSON.stringify(r1.body);
  assert.ok(!blob.includes(state.key.pkcs8_b64), 'never the private key');
  assert.ok(!/pkcs8/i.test(blob), 'no private key field');
});

await test('docs wiring: version 60.0.0 everywhere; registry/server.json, the server card, llms.txt, /api-docs and the /mcp page carry all five searchable names', () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(PREMIUM_VERSION, '60.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '60.0.0');
  assert.equal(SERVER_JSON.version, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.ok(PKG.description.startsWith('v60'), 'package.json describes v60');
  assert.ok(PKG.scripts.test.includes('test/v60.test.mjs'), 'npm test runs test/v60.test.mjs');
  // registry/server.json: the default manifest at the top level plus all five entries
  assert.deepEqual(SERVER_JSON, registryServerJson('60.0.0'));
  assert.deepEqual(SERVER_JSON.entries.map((e) => e.entry), FIVE);
  const { entries, ...top } = SERVER_JSON;
  assert.deepEqual(top, manifest('60.0.0'));
  for (const n of ['venice-prices', 'antseed-prices', 'llm-prices']) {
    const row = SERVER_JSON.entries.find((e) => e.entry === n);
    assert.ok(row, `registry/server.json lists ${n}`);
    assert.equal(row.name, `${REGISTRY_NAMESPACE}/${n}`);
    assert.ok(row.description.length <= 100);
  }
  // the server card (mcpDescription) lists all five entries with their names and titles
  const desc = mcpDescription(ORIGIN);
  assert.deepEqual(desc.registry.entries.map((e) => e.entry), FIVE);
  assert.deepEqual(desc.registry.entries.map((e) => e.name), REGISTRY_ENTRIES.map((e) => e.name));
  const byEntry = Object.fromEntries(desc.registry.entries.map((e) => [e.entry, e]));
  assert.equal(byEntry['venice-prices'].title, 'Venice Inference Prices');
  assert.equal(byEntry['antseed-prices'].title, 'AntSeed Seller Prices');
  assert.equal(byEntry['llm-prices'].title, 'LLM Inference Prices');
  assert.equal(desc.registry.manifest_version, '60.0.0');
  // llms.txt names all five entries, the v60 note and the publish/status routes
  const llms = llmsTxt({ origin: ORIGIN, fetchedAt: '2027-01-02T09:00:00.000Z' });
  for (const e of REGISTRY_ENTRIES) assert.ok(llms.includes(e.name), `llms.txt names ${e.name}`);
  assert.ok(llms.includes('v60'), 'llms.txt carries the v60 note');
  assert.ok(llms.includes('/api/registry/status') && llms.includes('/api/registry/publish'));
  // /api-docs and the /mcp install page name the new entries
  for (const e of REGISTRY_ENTRIES) assert.ok(SITE_PAGES_SRC.includes(e.name), `/api-docs names ${e.name}`);
  assert.ok(SITE_PAGES_SRC.includes('llm-prices') && SITE_PAGES_SRC.includes('antseed-prices') && SITE_PAGES_SRC.includes('venice-prices'));
  const page = mcpDescriptionHtml(ORIGIN, { examples: null, fetchedAt: null });
  for (const e of REGISTRY_ENTRIES) assert.ok(page.includes(e.name), `/mcp page names ${e.name}`);
  assert.ok(page.includes('Venice Inference Prices'));
  assert.ok(page.includes('AntSeed Seller Prices'));
  assert.ok(page.includes('LLM Inference Prices'));
});

console.log(`\nv60: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
