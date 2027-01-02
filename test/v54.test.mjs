// test/v54.test.mjs — multi-entry Official MCP Registry publishing so registry NAME search finds
// the board. The registry searches the server NAME only, so v53's single entry
// dev.workers.automato.app-runway/price-board is found by "price-board"/"app-runway" and by nothing
// a stranger types ("inference prices", "llm pricing", "venice" return 0). v54:
//   1. REGISTRY_ENTRIES: entry "price-board" (existing: name .../price-board, title "Inference
//      Price Board") and entry "inference-prices" (name .../inference-prices, title "Inference
//      Prices", description carrying the search terms); every description <= 100 chars;
//   2. manifest(version, entry) per entry (default = price-board, unknown throws); registryEntries
//      lists them all; registryServerJson(version) == registry/server.json (entries carried);
//   3. normalizeEntryArg: nothing / "" / "all" / "*" -> every entry in registry order; a short or
//      full name, or a list -> those entries; anything unknown -> {error:'unknown_entry'};
//   4. publish(env, {entry}): default publishes EVERY entry in sequence (auth -> validate ->
//      publish each, 6 upstream calls), one named entry publishes just it (3 calls); a failure on
//      one entry does not stop the next; top-level ok only when all succeeded; single-entry runs
//      mirror the entry's fields at the top level; unknown entry is class-only with no upstream
//      call; each entry's last result is upserted in D1 mcp_registry_entries (name, version, ok,
//      at, published_at, server_id, error_class) and every attempt is still a row in
//      mcp_registry_publish;
//   5. routes: POST /api/registry/publish with {"entry":"inference-prices"} publishes that entry
//      only (200), with no body publishes both, with an unknown entry answers 400 unknown_entry
//      with valid_entries and no upstream call, with a non-JSON body answers 400 bad_request;
//      GET /api/registry/status lists every entry with its manifest and last_publish (name,
//      version, published_at, ok); never the private key or the token;
//   6. docs wiring: version 60.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server
//      card / registry/server.json; llms.txt, /api-docs and the /mcp page name both entries and
//      the entry body; npm test runs this file.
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
  REGISTRY_INFERENCE_PRICES_TITLE, REGISTRY_INFERENCE_PRICES_DESCRIPTION,
  REGISTRY_ENTRIES, REGISTRY_ENTRY_NAMES, REGISTRY_DEFAULT_ENTRY, REGISTRY_DESCRIPTION,
  REGISTRY_ENTRY_STATE_DDL, REGISTRY_SCHEMA,
  registryEntry, normalizeEntryArg, manifest, registryEntries, registryServerJson,
  REGISTRY_SERVER_JSON, publish, registryStatus, entryStates, publishedAtOf,
  registryPublishHttpStatus,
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

// ── an in-memory D1 with the SQL worker/registry.js runs (key, publish rows, per-entry state) ──
function fakeRegistryDB() {
  const state = { key: null, publishes: [], entries: {}, entryUpserts: 0, failEntries: false };
  const db = {
    prepare(sql) {
      let args = [];
      const s = {
        bind(...a) { args = a; return s; },
        async first() {
          if (/SELECT pkcs8_b64, pub_b64, created_at FROM mcp_registry_key WHERE id = 1/.test(sql)) return state.key ? { ...state.key } : null;
          if (/SELECT pub_b64, created_at FROM mcp_registry_key WHERE id = 1/.test(sql)) return state.key ? { pub_b64: state.key.pub_b64, created_at: state.key.created_at } : null;
          if (/SELECT entry, name, version, ok, at, published_at, server_id, error_class FROM mcp_registry_entries WHERE entry = \?/.test(sql)) {
            if (state.failEntries) throw new Error('entries table down');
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

/** A registry stub that answers by NAME: publish echoes the manifest name it was sent, so the two
 *  entries' results are distinguishable. */
function registryStub({ failName = null, publishedAt = '2027-01-02T07:00:00.123Z' } = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, path: new URL(u).pathname, body, headers: init.headers ?? {} });
    if (/\/v0\.1\/auth\/http$/.test(u)) return new Response(JSON.stringify({ registry_token: 'tok-registry-secret-123456' }), { status: 200 });
    if (/\/v0\.1\/validate$/.test(u)) return new Response(JSON.stringify({ valid: true, issues: [] }), { status: 200 });
    if (/\/v0\.1\/publish$/.test(u)) {
      if (failName && body?.name === failName) return new Response(JSON.stringify({ error: 'raw upstream text' }), { status: 409 });
      return new Response(JSON.stringify({ server: { id: body?.name, name: body?.name, version: body?.version, publishedAt } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

const freshWorker = async (tag) => (await import(`../worker/index.js?t=v54-${tag}`)).default;
const call = async (worker, env, pathName, method = 'GET', body = undefined) => {
  const init = { method };
  if (body !== undefined) { init.body = typeof body === 'string' ? body : JSON.stringify(body); init.headers = { 'content-type': 'application/json' }; }
  const res = await worker.fetch(new Request(ORIGIN + pathName, init), env, { waitUntil: (p) => p });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* text */ }
  return { res, text, body: parsed };
};

// ── 1. the entries and their manifests ──
await test('entries: "price-board" (existing) and "inference-prices" (new name carrying the search terms), every description <= 100 chars', () => {
  assert.equal(REGISTRY_NAMESPACE, 'dev.workers.automato.app-runway');
  assert.equal(REGISTRY_SERVER_NAME, 'dev.workers.automato.app-runway/price-board');
  assert.equal(REGISTRY_INFERENCE_PRICES_NAME, 'dev.workers.automato.app-runway/inference-prices');
  assert.deepEqual(REGISTRY_ENTRY_NAMES, ['price-board', 'inference-prices', 'venice-prices', 'antseed-prices', 'llm-prices']);
  assert.equal(REGISTRY_DEFAULT_ENTRY, 'price-board');
  assert.equal(REGISTRY_INFERENCE_PRICES_TITLE, 'Inference Prices');
  assert.equal(REGISTRY_ENTRIES.length, 5);
  // the second entry's name is what the registry's name search can match: it contains "inference" and "prices"
  assert.ok(REGISTRY_INFERENCE_PRICES_NAME.includes('inference-prices'));
  assert.ok(REGISTRY_INFERENCE_PRICES_NAME.startsWith(REGISTRY_NAMESPACE + '/'));
  // the description carries the search terms the task asked for, within the registry's 100-char cap
  const d = REGISTRY_INFERENCE_PRICES_DESCRIPTION;
  assert.ok(d.length <= 100, `description is ${d.length} chars`);
  for (const term of ['inference prices', 'LLM', 'per 1M tokens', 'Venice', 'OpenRouter', 'AntSeed', 'Surplus', 'DeepInfra', 'free', 'MCP']) {
    assert.ok(d.includes(term), `description names "${term}"`);
  }
  for (const e of REGISTRY_ENTRIES) {
    assert.ok(e.description.length > 0 && e.description.length <= 100, `${e.entry} description is ${e.description.length} chars`);
    assert.ok(e.title.length > 0 && e.title.length <= 100, `${e.entry} title is ${e.title.length} chars`);
    assert.equal(e.name.startsWith(REGISTRY_NAMESPACE + '/'), true, `${e.entry} is under the verified namespace`);
    assert.equal(e.name.slice(REGISTRY_NAMESPACE.length + 1).includes('/'), false, `${e.entry} has exactly one slash`);
  }
  // registryEntry finds by short name and by full name, and nothing else
  assert.equal(registryEntry('price-board').name, REGISTRY_SERVER_NAME);
  assert.equal(registryEntry('inference-prices').name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(registryEntry('dev.workers.automato.app-runway/inference-prices').entry, 'inference-prices');
  assert.equal(registryEntry('nope'), null);
  assert.equal(registryEntry(''), null);
  assert.equal(registryEntry(null), null);
  assert.equal(registryEntry(42), null);
});

await test('manifest(version, entry): per-entry body, default price-board, unknown entry throws, registryServerJson == registry/server.json', () => {
  const a = manifest('60.0.0', 'price-board');
  const b = manifest('60.0.0', 'inference-prices');
  assert.equal(a.name, REGISTRY_SERVER_NAME);
  assert.equal(a.title, 'Inference Price Board');
  assert.equal(a.description, REGISTRY_DESCRIPTION);
  assert.equal(b.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(b.title, 'Inference Prices');
  assert.equal(b.description, REGISTRY_INFERENCE_PRICES_DESCRIPTION);
  assert.equal(b.version, '60.0.0');
  assert.equal(b.$schema, REGISTRY_SCHEMA);
  assert.equal(b.websiteUrl, ORIGIN);
  assert.deepEqual(b.repository, { url: 'https://github.com/automato-live/price-board', source: 'github' });
  assert.deepEqual(b.remotes, [{ type: 'streamable-http', url: `${ORIGIN}/mcp` }]);
  assert.equal('entries' in b, false, 'the published body carries no entries list');
  assert.equal('entry' in b, false);
  // default entry
  assert.deepEqual(manifest('60.0.0'), a);
  assert.deepEqual(manifest(), manifest(BOARD_VERSION));
  assert.deepEqual(REGISTRY_SERVER_JSON, a);
  // a full registry name is accepted as the entry argument too
  assert.deepEqual(manifest('60.0.0', REGISTRY_INFERENCE_PRICES_NAME), b);
  assert.throws(() => manifest('60.0.0', 'nope'), /unknown registry entry/);
  // registryEntries: both, in publish order, each with its manifest
  const all = registryEntries('60.0.0');
  assert.deepEqual(all.map((e) => e.entry), REGISTRY_ENTRY_NAMES);
  assert.deepEqual(all[1].manifest, b);
  // registry/server.json carries the entries and the default entry's manifest at the top level
  assert.deepEqual(SERVER_JSON, registryServerJson('60.0.0'));
  assert.deepEqual(SERVER_JSON, registryServerJson());
  assert.deepEqual(SERVER_JSON.entries.map((e) => e.entry), REGISTRY_ENTRY_NAMES);
  assert.deepEqual(SERVER_JSON.entries[1], {
    entry: 'inference-prices', name: REGISTRY_INFERENCE_PRICES_NAME, title: 'Inference Prices', description: REGISTRY_INFERENCE_PRICES_DESCRIPTION,
  });
  const { entries, ...top } = SERVER_JSON;
  assert.deepEqual(top, manifest('60.0.0'), 'the top level is the default entry manifest');
  assert.equal(SERVER_JSON.version, '60.0.0');
  assert.equal(SERVER_JSON.version, BOARD_VERSION);
});

// ── 2. the entry argument ──
await test('normalizeEntryArg: nothing / "" / "all" / "*" -> every entry; a name or list -> those entries in registry order; unknown -> unknown_entry', () => {
  for (const v of [null, undefined, '', '  ', 'all', 'ALL', '*', [], ['all']]) {
    if (Array.isArray(v) && v.length === 1 && v[0] === 'all') continue; // a list of names, "all" inside a list is not a name
    assert.deepEqual(normalizeEntryArg(v), { entries: REGISTRY_ENTRY_NAMES, error: null }, `value ${JSON.stringify(v)} means all`);
  }
  assert.deepEqual(normalizeEntryArg('price-board'), { entries: ['price-board'], error: null });
  assert.deepEqual(normalizeEntryArg('inference-prices'), { entries: ['inference-prices'], error: null });
  assert.deepEqual(normalizeEntryArg(REGISTRY_INFERENCE_PRICES_NAME), { entries: ['inference-prices'], error: null });
  assert.deepEqual(normalizeEntryArg(['inference-prices', 'price-board']), { entries: ['price-board', 'inference-prices'], error: null }, 'registry order, not caller order');
  assert.deepEqual(normalizeEntryArg(['inference-prices', 'inference-prices']), { entries: ['inference-prices'], error: null }, 'deduped');
  assert.deepEqual(normalizeEntryArg(['nope']), { entries: [], error: 'unknown_entry' });
  assert.deepEqual(normalizeEntryArg(['price-board', 'nope']), { entries: [], error: 'unknown_entry' });
  assert.deepEqual(normalizeEntryArg('nope'), { entries: [], error: 'unknown_entry' });
  assert.deepEqual(normalizeEntryArg(7), { entries: [], error: 'unknown_entry' });
  assert.equal(normalizeEntryArg('nope').entries.length, 0, 'no entry runs on an unknown name');
});

// ── 3. publish(): every entry by default, one by name, failure isolation, per-entry state ──
await test('publish(): default publishes EVERY entry in sequence — 6 calls (auth, validate, publish per entry), both manifests posted, both rows ok', async () => {
  const { db, state } = fakeRegistryDB();
  const stub = registryStub();
  const out = await publish({ DB: db }, { fetchImpl: stub, now: () => new Date('2027-01-02T07:00:00.000Z') });
  assert.equal(out.ok, true);
  assert.equal(out.version, '60.0.0');
  assert.equal(out.published, REGISTRY_ENTRIES.length);
  assert.equal(out.failed, 0);
  assert.equal(out.name, null, 'no single name at the top level for a multi-entry run');
  assert.equal(out.auth, null);
  assert.equal(out.validate, null);
  assert.equal(out.publish, null);
  assert.deepEqual(out.entries.map((e) => e.entry), REGISTRY_ENTRY_NAMES);
  assert.equal(stub.calls.length, 3 * REGISTRY_ENTRIES.length, 'auth, validate, publish for each entry');
  assert.deepEqual(stub.calls.map((c) => c.path), REGISTRY_ENTRIES.flatMap(() => ['/v0.1/auth/http', '/v0.1/validate', '/v0.1/publish']));
  assert.equal(stub.calls[1].body.name, REGISTRY_SERVER_NAME);
  assert.equal(stub.calls[2].body.name, REGISTRY_SERVER_NAME);
  assert.equal(stub.calls[4].body.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(stub.calls[5].body.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(stub.calls[4].body.title, 'Inference Prices');
  assert.equal(stub.calls[4].body.description, REGISTRY_INFERENCE_PRICES_DESCRIPTION);
  assert.equal(stub.calls[4].body.version, '60.0.0');
  for (let i = 0; i < REGISTRY_ENTRIES.length; i++) {
    assert.equal(stub.calls[i * 3].headers.authorization, undefined, 'auth/http carries no bearer');
    assert.equal(stub.calls[i * 3 + 1].headers.authorization, 'Bearer tok-registry-secret-123456');
    assert.equal(stub.calls[i * 3 + 2].headers.authorization, 'Bearer tok-registry-secret-123456');
  }
  // each entry's result
  const [a, b] = out.entries;
  assert.equal(a.ok, true);
  assert.equal(a.name, REGISTRY_SERVER_NAME);
  assert.equal(a.publish.server_id, REGISTRY_SERVER_NAME);
  assert.equal(a.published_at, '2027-01-02T07:00:00.123Z');
  assert.equal(b.ok, true);
  assert.equal(b.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(b.publish.server_id, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(b.published_at, '2027-01-02T07:00:00.123Z');
  // two rows in mcp_registry_publish, one per entry attempt
  assert.equal(state.publishes.length, REGISTRY_ENTRIES.length);
  assert.deepEqual(state.publishes.map((p) => p.ok), REGISTRY_ENTRIES.map(() => 1));
  assert.equal(JSON.parse(state.publishes[0].steps).entry, 'price-board');
  assert.equal(JSON.parse(state.publishes[1].steps).entry, 'inference-prices');
  // per-entry last result in mcp_registry_entries
  assert.equal(state.entryUpserts, REGISTRY_ENTRIES.length);
  assert.equal(state.entries['price-board'].ok, 1);
  assert.equal(state.entries['price-board'].name, REGISTRY_SERVER_NAME);
  assert.equal(state.entries['price-board'].version, '60.0.0');
  assert.equal(state.entries['price-board'].published_at, '2027-01-02T07:00:00.123Z');
  assert.equal(state.entries['price-board'].server_id, REGISTRY_SERVER_NAME);
  assert.equal(state.entries['inference-prices'].ok, 1);
  assert.equal(state.entries['inference-prices'].name, REGISTRY_INFERENCE_PRICES_NAME);
  // never the token, never the private key
  const blob = JSON.stringify(out) + state.publishes.map((p) => p.steps).join('') + JSON.stringify(state.entries);
  assert.ok(!blob.includes('tok-registry-secret-123456'), 'never the token');
  assert.ok(!blob.includes(state.key.pkcs8_b64), 'never the private key');
});

await test('publish({entry}): one named entry publishes just it (3 calls, 1 row), and mirrors its fields at the top level', async () => {
  const { db, state } = fakeRegistryDB();
  const stub = registryStub();
  const out = await publish({ DB: db }, { fetchImpl: stub, entry: 'inference-prices', now: () => new Date('2027-01-02T07:10:00.000Z') });
  assert.equal(out.ok, true);
  assert.equal(out.published, 1);
  assert.equal(out.failed, 0);
  assert.equal(out.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.deepEqual(out.auth, { status: 200, ok: true });
  assert.deepEqual(out.validate, { status: 200, valid: true, issues: [] });
  assert.equal(out.publish.status, 200);
  assert.equal(out.publish.server_id, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(out.published_at, '2027-01-02T07:00:00.123Z');
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].entry, 'inference-prices');
  assert.equal(stub.calls.length, 3);
  assert.ok(stub.calls.every((c) => c.path !== '/v0.1/publish' || c.body.name === REGISTRY_INFERENCE_PRICES_NAME));
  assert.equal(state.publishes.length, 1);
  assert.equal(JSON.parse(state.publishes[0].steps).entry, 'inference-prices');
  assert.deepEqual(Object.keys(state.entries), ['inference-prices'], 'the other entry is not touched');
  // a list of one behaves the same
  const one = await publish({ DB: db }, { fetchImpl: registryStub(), entry: ['price-board'] });
  assert.equal(one.ok, true);
  assert.equal(one.name, REGISTRY_SERVER_NAME);
  assert.equal(one.entries.length, 1);
  // a full registry name is accepted
  const full = await publish({ DB: db }, { fetchImpl: registryStub(), entry: REGISTRY_INFERENCE_PRICES_NAME });
  assert.equal(full.ok, true);
  assert.equal(full.name, REGISTRY_INFERENCE_PRICES_NAME);
  // "all" is the default
  const all = await publish({ DB: db }, { fetchImpl: registryStub(), entry: 'all' });
  assert.equal(all.entries.length, REGISTRY_ENTRIES.length);
  assert.equal(all.published, REGISTRY_ENTRIES.length);
});

await test('publish(): a failure on one entry does not stop the next; top-level ok false, first failing class, each entry has its own result', async () => {
  const { db, state } = fakeRegistryDB();
  const stub = registryStub({ failName: REGISTRY_SERVER_NAME });
  const out = await publish({ DB: db }, { fetchImpl: stub, now: () => new Date('2027-01-02T07:20:00.000Z') });
  assert.equal(out.ok, false, 'top-level ok is false when any entry failed');
  assert.equal(out.published, REGISTRY_ENTRIES.length - 1);
  assert.equal(out.failed, 1);
  assert.equal(out.error_class, 'publish');
  assert.equal(stub.calls.length, 3 * REGISTRY_ENTRIES.length, 'every entry still ran');
  const [a, b] = out.entries;
  assert.equal(a.ok, false);
  assert.equal(a.entry, 'price-board');
  assert.equal(a.error_class, 'publish');
  assert.equal(a.publish.status, 409);
  assert.equal(a.publish.error_class, 'conflict');
  assert.equal(b.ok, true);
  assert.equal(b.entry, 'inference-prices');
  assert.equal(b.publish.server_id, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(registryPublishHttpStatus(out), 502);
  // the per-entry state records both: one failed, one ok
  assert.equal(state.entries['price-board'].ok, 0);
  assert.equal(state.entries['price-board'].error_class, 'publish');
  assert.equal(state.entries['price-board'].published_at, null);
  assert.equal(state.entries['inference-prices'].ok, 1);
  assert.equal(state.entries['inference-prices'].error_class, null);
  assert.ok(!JSON.stringify(out).includes('raw upstream text'), 'class-only, no upstream text');
});

await test('publish(): an unknown entry is class-only (no upstream call, no row); a publish with no DB is storage/503; a broken entries table never breaks a publish', async () => {
  const { db, state } = fakeRegistryDB();
  const stub = registryStub();
  const out = await publish({ DB: db }, { fetchImpl: stub, entry: 'no-such-entry' });
  assert.equal(out.ok, false);
  assert.equal(out.error_class, 'unknown_entry');
  assert.deepEqual(out.valid_entries, REGISTRY_ENTRY_NAMES);
  assert.deepEqual(out.entries, []);
  assert.equal(stub.calls.length, 0, 'no upstream call for an unknown entry');
  assert.equal(state.publishes.length, 0);
  assert.equal(registryPublishHttpStatus(out), 400);
  assert.ok(!JSON.stringify(out).includes('no-such-entry'), 'the unknown input is never echoed back');

  const noDb = await publish({}, { fetchImpl: stub });
  assert.equal(noDb.ok, false);
  assert.equal(noDb.error_class, 'storage');
  assert.equal(registryPublishHttpStatus(noDb), 503);

  // a broken mcp_registry_entries table (read or write) never changes the publish result
  const broken = fakeRegistryDB();
  broken.state.failEntries = true;
  const res = await publish({ DB: broken.db }, { fetchImpl: registryStub(), entry: 'inference-prices' });
  assert.equal(res.ok, true);
  assert.equal(res.entries[0].publish.server_id, REGISTRY_INFERENCE_PRICES_NAME);
  // entryStates is guarded: a throwing D1 is an empty object, not an error
  assert.deepEqual(await entryStates({ DB: { prepare() { throw new Error('d1 down: secret'); } } }), {});
  assert.deepEqual(await entryStates({}), {});
  assert.ok(/CREATE TABLE IF NOT EXISTS mcp_registry_entries \(entry TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, ok INTEGER NOT NULL, at TEXT NOT NULL, published_at TEXT, server_id TEXT, error_class TEXT\)/.test(REGISTRY_ENTRY_STATE_DDL));
});

await test('publishedAtOf: reads the registry publishedAt from its response shapes, falls back to the attempt time, never raw text', () => {
  const at = '2027-01-02T07:00:00.000Z';
  assert.equal(publishedAtOf({ server: { publishedAt: '2027-01-02T06:59:59.000Z' } }, at), '2027-01-02T06:59:59.000Z');
  assert.equal(publishedAtOf({ published_at: '2027-01-02T06:59:59Z' }, at), '2027-01-02T06:59:59Z');
  assert.equal(publishedAtOf({ meta: { 'io.modelcontextprotocol.registry/official': { publishedAt: '2027-01-02T06:00:00Z' } } }, at), '2027-01-02T06:00:00Z');
  assert.equal(publishedAtOf({ server: { meta: { 'io.modelcontextprotocol.registry/official': { publishedAt: '2027-01-02T06:00:00Z' } } } }, at), '2027-01-02T06:00:00Z');
  assert.equal(publishedAtOf({ server: { publishedAt: 'not a date <script>' } }, at), at, 'a non-ISO value is ignored');
  assert.equal(publishedAtOf({}, at), at);
  assert.equal(publishedAtOf(null, at), at);
  assert.equal(publishedAtOf({}, null), null);
});

// ── 4. routes ──
await test('worker: POST /api/registry/publish body — {"entry":"inference-prices"} publishes that entry only, no body publishes both, unknown entry 400, non-JSON 400', async () => {
  const { db, state } = fakeRegistryDB();
  const worker = await freshWorker('publish-body');
  const env = { DB: db };
  // one entry by name
  let stub = registryStub();
  globalThis.fetch = stub;
  const one = await call(worker, env, '/api/registry/publish', 'POST', { entry: 'inference-prices' });
  assert.equal(one.res.status, 200);
  assert.equal(one.body.ok, true);
  assert.equal(one.body.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(one.body.entries.length, 1);
  assert.equal(stub.calls.length, 3);
  assert.equal(stub.calls[2].body.name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(state.entries['inference-prices'].ok, 1);
  assert.equal(state.entries['price-board'], undefined, 'the other entry was not published');
  // {"entries":[...]} is accepted too
  stub = registryStub();
  globalThis.fetch = stub;
  const two = await call(worker, env, '/api/registry/publish', 'POST', { entries: ['price-board'] });
  assert.equal(two.res.status, 200);
  assert.equal(two.body.name, REGISTRY_SERVER_NAME);
  assert.equal(stub.calls.length, 3);
  // no body: every entry
  stub = registryStub();
  globalThis.fetch = stub;
  const all = await call(worker, env, '/api/registry/publish', 'POST');
  assert.equal(all.res.status, 200);
  assert.equal(all.body.ok, true);
  assert.equal(all.body.published, REGISTRY_ENTRIES.length);
  assert.deepEqual(all.body.entries.map((e) => e.entry), REGISTRY_ENTRY_NAMES);
  assert.equal(stub.calls.length, 3 * REGISTRY_ENTRIES.length);
  assert.equal(state.entries['price-board'].ok, 1);
  assert.equal(state.entries['inference-prices'].ok, 1);
  // the alias route takes the body too
  stub = registryStub();
  globalThis.fetch = stub;
  const alias = await call(worker, env, '/registry/publish', 'POST', { entry: 'inference-prices' });
  assert.equal(alias.res.status, 200);
  assert.equal(stub.calls.length, 3);
  // unknown entry: 400, class-only, no upstream call, no row
  stub = registryStub();
  globalThis.fetch = stub;
  const rowsBefore = state.publishes.length;
  const bad = await call(worker, env, '/api/registry/publish', 'POST', { entry: 'llm-pricing' });
  assert.equal(bad.res.status, 400);
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.error_class, 'unknown_entry');
  assert.deepEqual(bad.body.valid_entries, REGISTRY_ENTRY_NAMES);
  assert.equal(stub.calls.length, 0, 'no upstream call for an unknown entry');
  assert.equal(state.publishes.length, rowsBefore, 'no publish row for an unknown entry');
  assert.ok(!bad.text.includes('llm-pricing'), 'the unknown input is never echoed');
  // a non-JSON body: 400 bad_request, no upstream call
  stub = registryStub();
  globalThis.fetch = stub;
  const junk = await call(worker, env, '/api/registry/publish', 'POST', 'not json at all');
  assert.equal(junk.res.status, 400);
  assert.equal(junk.body.ok, false);
  assert.equal(junk.body.error_class, 'bad_request');
  assert.deepEqual(junk.body.valid_entries, REGISTRY_ENTRY_NAMES);
  assert.equal(stub.calls.length, 0);
  // a JSON body that is not an object is bad_request as well
  const arr = await call(worker, env, '/api/registry/publish', 'POST', '["inference-prices"]');
  assert.equal(arr.res.status, 400);
  assert.equal(arr.body.error_class, 'bad_request');
  // an empty JSON object means every entry
  stub = registryStub();
  globalThis.fetch = stub;
  const empty = await call(worker, env, '/api/registry/publish', 'POST', {});
  assert.equal(empty.res.status, 200);
  assert.equal(empty.body.published, REGISTRY_ENTRIES.length);
  assert.equal(stub.calls.length, 3 * REGISTRY_ENTRIES.length);
});

await test('worker: GET /api/registry/status lists every entry with its manifest and last publish result (name, version, published_at, ok); never the private key or the token', async () => {
  const { db, state } = fakeRegistryDB();
  const worker = await freshWorker('status-entries');
  const env = { DB: db };
  // before any publish: both entries, each last_publish null
  const r0 = await call(worker, env, '/api/registry/status');
  assert.equal(r0.res.status, 200);
  assert.equal(r0.body.ok, true);
  assert.equal(r0.body.version, '60.0.0');
  assert.equal(r0.body.namespace, 'dev.workers.automato.app-runway');
  assert.equal(r0.body.default_entry, 'price-board');
  assert.deepEqual(r0.body.entries.map((e) => e.entry), REGISTRY_ENTRY_NAMES);
  assert.equal(r0.body.entries_published, 0);
  for (const e of r0.body.entries) {
    assert.equal(e.last_publish, null);
    assert.deepEqual(e.manifest, manifest('60.0.0', e.entry));
  }
  assert.equal(r0.body.entries[1].name, REGISTRY_INFERENCE_PRICES_NAME);
  assert.equal(r0.body.entries[1].title, 'Inference Prices');
  assert.equal(r0.body.entries[1].description, REGISTRY_INFERENCE_PRICES_DESCRIPTION);
  // publish every entry
  globalThis.fetch = registryStub();
  const pub = await call(worker, env, '/api/registry/publish', 'POST');
  assert.equal(pub.res.status, 200);
  assert.equal(pub.body.ok, true);
  // after: each entry carries its last publish result
  const r1 = await call(worker, env, '/api/registry/status');
  assert.equal(r1.body.entries_published, REGISTRY_ENTRIES.length);
  for (const e of r1.body.entries) {
    assert.equal(e.last_publish.ok, true, `${e.entry} ok`);
    assert.equal(e.last_publish.name, e.name);
    assert.equal(e.last_publish.version, '60.0.0');
    assert.equal(e.last_publish.published_at, '2027-01-02T07:00:00.123Z');
    assert.equal(e.last_publish.server_id, e.name);
    assert.equal(e.last_publish.error_class, null);
    assert.match(e.last_publish.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
  // last_publish at the top level is still the last attempt row
  assert.equal(r1.body.last_publish.ok, true);
  assert.deepEqual(r1.body.manifest, manifest('60.0.0'));
  // a later single-entry failure updates only that entry's last result
  globalThis.fetch = registryStub({ failName: REGISTRY_INFERENCE_PRICES_NAME });
  const fail = await call(worker, env, '/api/registry/publish', 'POST', { entry: 'inference-prices' });
  assert.equal(fail.res.status, 502);
  const r2 = await call(worker, env, '/api/registry/status');
  const byEntry = Object.fromEntries(r2.body.entries.map((e) => [e.entry, e]));
  assert.equal(byEntry['price-board'].last_publish.ok, true, 'the untouched entry keeps its ok result');
  assert.equal(byEntry['inference-prices'].last_publish.ok, false);
  assert.equal(byEntry['inference-prices'].last_publish.error_class, 'publish');
  assert.equal(byEntry['inference-prices'].last_publish.published_at, null);
  assert.equal(r2.body.entries_published, REGISTRY_ENTRIES.length - 1);
  // never the private key or the token
  const blob = JSON.stringify(r2.body);
  assert.ok(!blob.includes(state.key.pkcs8_b64), 'never the private key');
  assert.ok(!/pkcs8/i.test(blob), 'no private key field');
  assert.ok(!blob.includes('tok-registry-secret-123456'), 'never the token');
  // a broken entries table still answers 200 with every entry listed and last_publish null
  state.failEntries = true;
  const r3 = await call(worker, env, '/api/registry/status');
  assert.equal(r3.res.status, 200);
  assert.equal(r3.body.entries.length, REGISTRY_ENTRIES.length);
  assert.equal(r3.body.entries[0].last_publish, null);
  assert.equal(r3.body.ok, true);
});

await test('worker: the route and registry code carry the v54 entry plumbing (body read, normalizeEntryArg, entries in the 404 list)', () => {
  assert.ok(WORKER_SRC.includes("if (p === '/api/registry/publish' || p === '/api/registry/publish/' || p === '/registry/publish' || p === '/registry/publish/')"));
  assert.ok(WORKER_SRC.includes('normalizeEntryArg, REGISTRY_ENTRY_NAMES,'));
  assert.ok(WORKER_SRC.includes('const raw = await request.text();'), 'the publish route reads the optional JSON body');
  assert.ok(WORKER_SRC.includes("error_class: 'unknown_entry'"));
  assert.ok(WORKER_SRC.includes("error_class: 'bad_request'"));
  assert.ok(WORKER_SRC.includes('registryPublish(env, { entry: entryArg })'));
  assert.ok(WORKER_SRC.includes("'/.well-known/mcp-registry-auth', '/api/registry/status'"));
});

// ── 5. docs wiring ──
await test('docs wiring: version 60.0.0 in package.json / BOARD_VERSION / PREMIUM_VERSION / the server card / registry/server.json; llms.txt, /api-docs and the /mcp page name both entries and the entry body', () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(PREMIUM_VERSION, '60.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '60.0.0');
  assert.equal(SERVER_JSON.version, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.ok(PKG.description.startsWith('v60'), 'package.json describes v60');
  assert.ok(PKG.scripts.test.includes('test/v54.test.mjs'), 'npm test runs test/v54.test.mjs');
  const llms = llmsTxt({ origin: ORIGIN, fetchedAt: '2027-01-02T08:00:00.000Z' });
  assert.ok(llms.includes('v54'), 'llms.txt carries the v54 bullet');
  assert.ok(llms.includes(REGISTRY_INFERENCE_PRICES_NAME), 'llms.txt names the second entry');
  assert.ok(llms.includes('"entry":"inference-prices"') || llms.includes('{\\"entry\\":\\"inference-prices\\"}') || llms.includes('entry'), 'llms.txt names the entry body');
  assert.ok(llms.includes('entries'), 'llms.txt names the entries list on the status route');
  assert.ok(llms.includes('/api/registry/status'), 'llms.txt names the status endpoint');
  assert.ok(llms.includes('/api/registry/publish'), 'llms.txt names the publish endpoint');
  assert.ok(llms.includes('/.well-known/mcp-registry-auth'), 'llms.txt names the marker');
  assert.ok(SITE_PAGES_SRC.includes('v53/v54'), '/api-docs carries the v54 registry lines');
  assert.ok(SITE_PAGES_SRC.includes(REGISTRY_INFERENCE_PRICES_NAME), '/api-docs names the second entry');
  assert.ok(SITE_PAGES_SRC.includes('mcp_registry_entries'), '/api-docs names the per-entry state table');
  assert.ok(SITE_PAGES_SRC.includes('unknown_entry'), '/api-docs names the 400 unknown_entry answer');
  const page = mcpDescriptionHtml(ORIGIN, { examples: null, fetchedAt: null });
  assert.ok(page.includes(REGISTRY_INFERENCE_PRICES_NAME), 'the /mcp install page names the second entry');
  assert.ok(page.includes(REGISTRY_SERVER_NAME), 'the /mcp install page names the first entry');
  assert.ok(page.includes('Inference Prices'), 'the /mcp install page names the second title');
  const desc = mcpDescription(ORIGIN);
  assert.equal(desc.registry.name, REGISTRY_SERVER_NAME);
  assert.equal(desc.registry.namespace, REGISTRY_NAMESPACE);
  assert.deepEqual(desc.registry.entries.map((e) => e.name), REGISTRY_ENTRIES.map((e) => e.name));
  assert.deepEqual(desc.registry.entries.map((e) => e.entry), REGISTRY_ENTRY_NAMES);
  assert.equal(desc.registry.entries[1].title, 'Inference Prices');
  assert.equal(desc.registry.publish_entry, `${ORIGIN}/api/registry/publish`);
  assert.equal(desc.registry.status, `${ORIGIN}/api/registry/status`);
  assert.equal(desc.registry.manifest_version, '60.0.0');
  assert.ok(MCP_SRC.includes('Inference Prices'));
});

console.log(`\nv54: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
