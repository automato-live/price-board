// worker/registry.js — v53/v54: publish the board's /mcp to the OFFICIAL MCP REGISTRY
// (registry.modelcontextprotocol.io) from inside the worker, under the domain-verified namespace
// dev.workers.automato.app-runway (the registry hosts workers.dev namespaces; the auth domain is
// the board host, app-runway.automato.workers.dev).
//
// v54: MULTI-ENTRY. The registry's search matches the server NAME only, so one entry named
// ".../price-board" is found by "price-board"/"app-runway" and by nothing a stranger types. The
// worker now publishes a LIST of named entries under the same namespace, same endpoint.
// v60: the three search terms people actually type are server names of their own:
//   entry "price-board"      -> dev.workers.automato.app-runway/price-board       (title "Inference Price Board")
//   entry "inference-prices" -> dev.workers.automato.app-runway/inference-prices  (title "Inference Prices")
//   entry "venice-prices"    -> dev.workers.automato.app-runway/venice-prices     (title "Venice Inference Prices")
//   entry "antseed-prices"   -> dev.workers.automato.app-runway/antseed-prices    (title "AntSeed Seller Prices")
//   entry "llm-prices"       -> dev.workers.automato.app-runway/llm-prices        (title "LLM Inference Prices")
// REGISTRY_ENTRIES holds them; manifest(version, entry) is the server.json object for one entry;
// registryServerJson(version) is the repo file (registry/server.json = the default entry's
// manifest + the entries list). publish(env, {entry}) publishes ONE named entry, a list of names,
// or (default, no entry) every entry in sequence, one run in flight at a time; each entry's
// outcome is recorded in D1 table mcp_registry_entries (the last result per entry) as well as in
// mcp_registry_publish (the last 10 attempts). /api/registry/status lists every entry with its
// last publish result (name, version, published_at, ok).
//
// The registry's HTTP domain auth only accepts an Ed25519 signature over an RFC3339 timestamp
// within ±15 seconds of the request, so the worker signs and POSTs at call time:
//
//   1. KEY — ensureKey(env) lazily generates ONE Ed25519 pair with WebCrypto
//      (crypto.subtle.generateKey({name:'Ed25519'}, true, ['sign','verify'])) and stores it base64
//      in D1 table mcp_registry_key (one row, id = 1): pkcs8_b64 = the PKCS8 private key,
//      pub_b64 = the raw 32-byte public key, created_at. Idempotent: it reads first and uses
//      INSERT OR IGNORE, then re-reads, so a concurrent first call cannot leave a signature that
//      does not match the served marker. A key stored by v44 in the legacy table registry_key is
//      migrated into mcp_registry_key on first use (so the marker the registry may already have
//      fetched stays the same). NO key material is ever in code, logged, or returned by any route.
//   2. MARKER — wellKnownAuth(env): GET /.well-known/mcp-registry-auth, text/plain; charset=utf-8,
//      Cache-Control: public, max-age=300, body exactly
//      "v=MCPv1; k=ed25519; p=<base64 raw 32-byte public key>\n". Read from mcp_registry_key, then
//      the legacy registry_key, then the MCP_REGISTRY_AUTH_MARKER constant from worker/mcp.js
//      (before the first publish). A failed D1 read is a 503 class-only text body.
//   3. SIGN — signTimestamp(pkcs8_b64, ts): import PKCS8, sign the UTF-8 timestamp string alone
//      (the legacy HTTP proof has no domain prefix), lowercase hex (128 chars).
//   4. MANIFEST — manifest(version): the server.json object, kept equal to registry/server.json
//      (test/v53.test.mjs asserts it).
//   5. PUBLISH — publish(env): timestamp = current UTC "YYYY-MM-DDTHH:MM:SSZ" (no fractional
//      seconds), POST /v0.1/auth/http {domain, timestamp, signed_timestamp} (20s timeout) ->
//      registry_token, POST /v0.1/validate with the manifest and Authorization: Bearer <token>,
//      then POST /v0.1/publish the same way. Each step's status and a CLASS-ONLY error are kept in
//      D1 table mcp_registry_publish (at, ok, steps json; the last 10 rows are kept). Returns
//      {ok, version, name, auth:{status}, validate:{valid, issues, status}, publish:{status,
//      server_id | error_class}, at} — never the private key, never the token, never raw upstream
//      text (only the registry's own small validate issues array, each truncated to 200 chars).

import {
  BOARD_CANONICAL_ORIGIN, BOARD_DISPLAY_NAME, BOARD_VERSION,
  MCP_REGISTRY_AUTH_MARKER, MCP_REGISTRY_HTTP_PUBKEY, mcpEndpointUrl,
} from './mcp.js';

export const REGISTRY_DOMAIN = 'app-runway.automato.workers.dev';
export const REGISTRY_BASE = 'https://registry.modelcontextprotocol.io';
export const REGISTRY_AUTH_PATH = '/v0.1/auth/http';
export const REGISTRY_VALIDATE_PATH = '/v0.1/validate';
export const REGISTRY_PUBLISH_PATH = '/v0.1/publish';
/** Kept from v44 for reference/tests: the paths the worker knows how to call. */
export const REGISTRY_AUTH_PATHS = [REGISTRY_AUTH_PATH];
export const REGISTRY_PUBLISH_PATHS = [REGISTRY_PUBLISH_PATH];
export const REGISTRY_MARKER_PATH = '/.well-known/mcp-registry-auth';
export const REGISTRY_RATE_LIMIT_MS = 60000;
export const REGISTRY_REPO_URL = 'https://github.com/automato-live/price-board';
/** The domain-verified namespace the registry hands this worker (reverse-DNS of the host). */
export const REGISTRY_NAMESPACE = 'dev.workers.automato.app-runway';
/** v53: the first entry (kept as the default entry and default manifest). */
export const REGISTRY_SERVER_NAME = `${REGISTRY_NAMESPACE}/price-board`;
/** v54: the second entry — the name a stranger's search for "inference prices" can hit. */
export const REGISTRY_INFERENCE_PRICES_NAME = `${REGISTRY_NAMESPACE}/inference-prices`;
export const REGISTRY_INFERENCE_PRICES_TITLE = 'Inference Prices';
export const REGISTRY_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
export const REGISTRY_TIMEOUT_MS = 20000;
export const REGISTRY_PUBLISH_KEEP = 10;
export const REGISTRY_MAX_ISSUES = 20;
export const REGISTRY_ISSUE_MAX_CHARS = 200;

/** Honest, static, <= 100 characters (the registry's schema caps description at 100; test/v54
 *  asserts the length of every entry's description). */
export const REGISTRY_DESCRIPTION =
  'Free keyless live LLM inference prices: Venice, OpenRouter, AntSeed, Surplus, DeepInfra; MCP tools.';
/** v54: the second entry's description — 99 characters, carries the search terms (live, LLM,
 *  inference prices, per 1M tokens, every venue name, free, MCP). */
export const REGISTRY_INFERENCE_PRICES_DESCRIPTION =
  'Live LLM inference prices per 1M tokens: Venice, OpenRouter, AntSeed, Surplus, DeepInfra; free MCP.';

/** v60: the searchable-name entries — the terms a stranger types into the registry's name search
 *  ("venice", "antseed", "llm prices"). Each description stays <= 100 chars (registry schema) and
 *  names all five venues plus the /mcp endpoint. */
export const REGISTRY_VENICE_PRICES_NAME = `${REGISTRY_NAMESPACE}/venice-prices`;
export const REGISTRY_VENICE_PRICES_TITLE = 'Venice Inference Prices';
export const REGISTRY_VENICE_PRICES_DESCRIPTION =
  'Venice inference prices beside OpenRouter, AntSeed, Surplus, DeepInfra; per 1M tokens, free /mcp.';
export const REGISTRY_ANTSEED_PRICES_NAME = `${REGISTRY_NAMESPACE}/antseed-prices`;
export const REGISTRY_ANTSEED_PRICES_TITLE = 'AntSeed Seller Prices';
export const REGISTRY_ANTSEED_PRICES_DESCRIPTION =
  'AntSeed seller prices beside Venice, OpenRouter, Surplus, DeepInfra; per 1M tokens, free /mcp.';
export const REGISTRY_LLM_PRICES_NAME = `${REGISTRY_NAMESPACE}/llm-prices`;
export const REGISTRY_LLM_PRICES_TITLE = 'LLM Inference Prices';
export const REGISTRY_LLM_PRICES_DESCRIPTION =
  'LLM inference prices per 1M tokens: Venice, OpenRouter, AntSeed, Surplus, DeepInfra; free /mcp.';

/** v54: the named entries the worker publishes under its namespace, in publish order. `entry` is
 *  the short name the publish API takes (POST /api/registry/publish {"entry":"inference-prices"}).
 *  v60: five entries; the first two are unchanged, the last three carry the searchable names. */
export const REGISTRY_ENTRIES = [
  { entry: 'price-board', name: REGISTRY_SERVER_NAME, title: BOARD_DISPLAY_NAME, description: REGISTRY_DESCRIPTION },
  {
    entry: 'inference-prices',
    name: REGISTRY_INFERENCE_PRICES_NAME,
    title: REGISTRY_INFERENCE_PRICES_TITLE,
    description: REGISTRY_INFERENCE_PRICES_DESCRIPTION,
  },
  {
    entry: 'venice-prices',
    name: REGISTRY_VENICE_PRICES_NAME,
    title: REGISTRY_VENICE_PRICES_TITLE,
    description: REGISTRY_VENICE_PRICES_DESCRIPTION,
  },
  {
    entry: 'antseed-prices',
    name: REGISTRY_ANTSEED_PRICES_NAME,
    title: REGISTRY_ANTSEED_PRICES_TITLE,
    description: REGISTRY_ANTSEED_PRICES_DESCRIPTION,
  },
  {
    entry: 'llm-prices',
    name: REGISTRY_LLM_PRICES_NAME,
    title: REGISTRY_LLM_PRICES_TITLE,
    description: REGISTRY_LLM_PRICES_DESCRIPTION,
  },
];
export const REGISTRY_ENTRY_NAMES = REGISTRY_ENTRIES.map((e) => e.entry);
export const REGISTRY_DEFAULT_ENTRY = 'price-board';

/** The definition of one named entry, or null. Accepts the short name ("inference-prices") or the
 *  full registry name ("dev.workers.automato.app-runway/inference-prices"). */
export function registryEntry(name) {
  if (typeof name !== 'string') return null;
  const s = name.trim();
  if (!s) return null;
  return REGISTRY_ENTRIES.find((e) => e.entry === s || e.name === s) ?? null;
}

/** v54: what the publish route and publish() accept as the `entry` argument: nothing / "" / "all"
 *  / "*" -> every entry; a name or a list of names -> those entries in registry order; anything
 *  unrecognised -> { error: 'unknown_entry' } (class-only: the input is never echoed back). */
export function normalizeEntryArg(entry) {
  const all = REGISTRY_ENTRY_NAMES.slice();
  if (entry == null) return { entries: all, error: null };
  if (typeof entry === 'string' && ['', 'all', '*'].includes(entry.trim().toLowerCase())) return { entries: all, error: null };
  const list = Array.isArray(entry) ? entry : [entry];
  if (!list.length) return { entries: all, error: null };
  const picked = new Set();
  for (const x of list) {
    const def = registryEntry(x);
    if (!def) return { entries: [], error: 'unknown_entry' };
    picked.add(def.entry);
  }
  // keep registry order, never the caller's
  return { entries: all.filter((n) => picked.has(n)), error: null };
}

/** D1 tables: the worker's registry keypair (one row, id = 1), the last publish attempts, and
 *  (v54) the last publish result per named entry. */
export const REGISTRY_KEY_DDL =
  'CREATE TABLE IF NOT EXISTS mcp_registry_key (id INTEGER PRIMARY KEY CHECK(id=1), pkcs8_b64 TEXT NOT NULL, pub_b64 TEXT NOT NULL, created_at TEXT NOT NULL)';
export const REGISTRY_PUBLISH_DDL =
  'CREATE TABLE IF NOT EXISTS mcp_registry_publish (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, ok INTEGER NOT NULL, steps TEXT NOT NULL)';
export const REGISTRY_ENTRY_STATE_DDL =
  'CREATE TABLE IF NOT EXISTS mcp_registry_entries (entry TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL, ok INTEGER NOT NULL, at TEXT NOT NULL, published_at TEXT, server_id TEXT, error_class TEXT)';

/** The exact object POSTed to /v0.1/validate and /v0.1/publish for ONE entry — kept equal to
 *  registry/server.json (minus its `entries` list) for the default entry by test/v54.test.mjs.
 *  version follows BOARD_VERSION; entry defaults to the first entry ("price-board"). */
export function manifest(version = BOARD_VERSION, entry = REGISTRY_DEFAULT_ENTRY) {
  const def = registryEntry(entry);
  if (!def) throw new TypeError(`manifest: unknown registry entry "${String(entry).slice(0, 40)}"`);
  return {
    $schema: REGISTRY_SCHEMA,
    name: def.name,
    title: def.title,
    description: def.description,
    version: String(version ?? BOARD_VERSION),
    websiteUrl: BOARD_CANONICAL_ORIGIN,
    repository: { url: REGISTRY_REPO_URL, source: 'github' },
    remotes: [{ type: 'streamable-http', url: mcpEndpointUrl(BOARD_CANONICAL_ORIGIN) }],
  };
}

/** The manifest at the board's current version (the default entry; kept for older imports). */
export const REGISTRY_SERVER_JSON = manifest(BOARD_VERSION);

/** v54: every entry with its manifest at `version` (the order they are published in). */
export function registryEntries(version = BOARD_VERSION) {
  return REGISTRY_ENTRIES.map((e) => ({
    entry: e.entry,
    name: e.name,
    title: e.title,
    description: e.description,
    manifest: manifest(version, e.entry),
  }));
}

/** v54: the repo file registry/server.json — the default entry's manifest at the top level (so
 *  every existing reader of server.json keeps working) plus the full `entries` list. What gets
 *  POSTed to the registry is manifest(version, entry) (no `entries` key). */
export function registryServerJson(version = BOARD_VERSION) {
  return {
    ...manifest(version, REGISTRY_DEFAULT_ENTRY),
    entries: REGISTRY_ENTRIES.map((e) => ({ entry: e.entry, name: e.name, title: e.title, description: e.description })),
  };
}

const ENC = new TextEncoder();

function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64) {
  const s = atob(String(b64));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

/** A stored public key is usable only when it is canonical base64 of exactly 32 bytes. */
export function isRawEd25519Pubkey(b64) {
  if (typeof b64 !== 'string' || !b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return false;
  try { return base64ToBytes(b64).length === 32; } catch { return false; }
}

/** RFC3339 UTC without fractional seconds: "YYYY-MM-DDTHH:MM:SSZ" — the exact string that is signed. */
export function formatRegistryTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw new TypeError('formatRegistryTimestamp: invalid date');
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The marker body for a raw 32-byte public key (base64): exactly what the registry fetches. */
export function markerFor(pubB64) {
  return `v=MCPv1; k=ed25519; p=${pubB64}\n`;
}

const isNoSuchTable = (e) => /no such table/i.test(String(e?.message ?? e ?? ''));

/** Reads the stored public key: mcp_registry_key first, then the v44 table registry_key.
 *  Returns { pub_b64, created_at, source } or null. Throws only on a real D1 failure (a missing
 *  table is "no key yet", never an error). */
async function readStoredPub(env) {
  if (!env?.DB) return null;
  let row = null;
  try {
    row = await env.DB.prepare('SELECT pub_b64, created_at FROM mcp_registry_key WHERE id = 1').first();
  } catch (e) {
    if (!isNoSuchTable(e)) throw e;
  }
  if (row && isRawEd25519Pubkey(row.pub_b64)) return { pub_b64: row.pub_b64, created_at: row.created_at ?? null, source: 'd1' };
  try {
    const legacy = await env.DB.prepare('SELECT pubkey, created_at FROM registry_key WHERE id = 1').first();
    if (legacy && isRawEd25519Pubkey(legacy.pubkey)) return { pub_b64: legacy.pubkey, created_at: legacy.created_at ?? null, source: 'legacy' };
  } catch (e) {
    if (!isNoSuchTable(e)) throw e;
  }
  return null;
}

/** The domain-verification marker text. Throws on a D1 read failure (the route answers 503).
 *  Before any key exists it serves the MCP_REGISTRY_AUTH_MARKER constant. */
export async function markerText(env) {
  const stored = await readStoredPub(env);
  if (stored) return markerFor(stored.pub_b64);
  return MCP_REGISTRY_AUTH_MARKER;
}

/** v44 compatibility: the marker, never throwing — falls back to the constant on any failure. */
export async function registryAuthMarker(env) {
  try { return await markerText(env); } catch { return MCP_REGISTRY_AUTH_MARKER; }
}

/** GET /.well-known/mcp-registry-auth as a Response: 200 text/plain (public, max-age=300) with the
 *  marker body, or 503 with a class-only text body when D1 cannot be read. Never a key or a stack. */
export async function wellKnownAuth(env) {
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' };
  try {
    const body = await markerText(env);
    return new Response(body, { status: 200, headers: { ...headers, 'cache-control': 'public, max-age=300' } });
  } catch {
    return new Response('registry key unavailable\n', { status: 503, headers: { ...headers, 'cache-control': 'no-store' } });
  }
}

/** Loads the stored keypair, or generates and stores one ONCE. Returns
 *  { pubkey, pkcs8_b64, created_at, created } — the private key stays in D1 and in memory only. */
export async function ensureKey(env) {
  if (!env?.DB) throw new Error('no database bound');
  await env.DB.prepare(REGISTRY_KEY_DDL).run();
  const read = async () => {
    try {
      return await env.DB.prepare('SELECT pkcs8_b64, pub_b64, created_at FROM mcp_registry_key WHERE id = 1').first();
    } catch (e) {
      if (isNoSuchTable(e)) return null;
      throw e;
    }
  };
  let row = await read();
  if (row && isRawEd25519Pubkey(row.pub_b64) && typeof row.pkcs8_b64 === 'string' && row.pkcs8_b64) {
    return { pubkey: row.pub_b64, pkcs8_b64: row.pkcs8_b64, created_at: row.created_at ?? null, created: false };
  }
  // v44 migration: reuse the keypair already stored in the legacy registry_key table.
  try {
    const legacy = await env.DB.prepare('SELECT pubkey, privkey, created_at FROM registry_key WHERE id = 1').first();
    if (legacy && isRawEd25519Pubkey(legacy.pubkey) && typeof legacy.privkey === 'string' && legacy.privkey) {
      const at = legacy.created_at ?? new Date().toISOString();
      await env.DB.prepare('INSERT OR IGNORE INTO mcp_registry_key (id, pkcs8_b64, pub_b64, created_at) VALUES (1, ?, ?, ?)')
        .bind(legacy.privkey, legacy.pubkey, at).run();
      const stored = await read();
      if (stored && isRawEd25519Pubkey(stored.pub_b64) && typeof stored.pkcs8_b64 === 'string' && stored.pkcs8_b64) {
        return { pubkey: stored.pub_b64, pkcs8_b64: stored.pkcs8_b64, created_at: stored.created_at ?? at, created: false };
      }
      return { pubkey: legacy.pubkey, pkcs8_b64: legacy.privkey, created_at: at, created: false };
    }
  } catch (e) {
    if (!isNoSuchTable(e)) throw e;
  }
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8Der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const pub_b64 = bytesToBase64(rawPub);
  const pkcs8_b64 = bytesToBase64(pkcs8Der);
  const created_at = new Date().toISOString();
  await env.DB.prepare('INSERT OR IGNORE INTO mcp_registry_key (id, pkcs8_b64, pub_b64, created_at) VALUES (1, ?, ?, ?)')
    .bind(pkcs8_b64, pub_b64, created_at).run();
  // Re-read: a concurrent first call may have inserted its own key first. Sign with whatever is
  // stored, so the signature always matches the marker the registry fetches.
  const stored = await read();
  if (stored && isRawEd25519Pubkey(stored.pub_b64) && typeof stored.pkcs8_b64 === 'string' && stored.pkcs8_b64) {
    return { pubkey: stored.pub_b64, pkcs8_b64: stored.pkcs8_b64, created_at: stored.created_at ?? created_at, created: stored.pub_b64 === pub_b64 };
  }
  return { pubkey: pub_b64, pkcs8_b64, created_at, created: true };
}

/** Signs the timestamp string alone (UTF-8, no domain prefix) with the stored PKCS8 Ed25519 key;
 *  lowercase hex (128 chars). */
export async function signTimestamp(pkcs8_b64, ts) {
  if (typeof ts !== 'string' || !ts) throw new TypeError('signTimestamp: timestamp string required');
  const key = await crypto.subtle.importKey('pkcs8', base64ToBytes(pkcs8_b64), { name: 'Ed25519' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, key, ENC.encode(ts));
  return bytesToHex(new Uint8Array(sig));
}

/** Pulls the bearer token out of the auth/http response: registry_token, token or access_token
 *  (top level or under data). */
export function extractRegistryToken(json) {
  for (const v of [json?.registry_token, json?.token, json?.access_token, json?.data?.registry_token, json?.data?.token, json?.data?.access_token]) {
    if (typeof v === 'string' && v.trim()) return v;
  }
  return null;
}

/** Class-only error label: never upstream text. */
export function errorClass(e) {
  if (typeof e === 'number') {
    if (e === 400) return 'bad_request';
    if (e === 401 || e === 403) return 'unauthorized';
    if (e === 404) return 'not_found';
    if (e === 409) return 'conflict';
    if (e === 422) return 'unprocessable';
    if (e === 429) return 'rate_limited';
    if (e >= 500) return 'upstream_error';
    return e === 0 ? 'network_error' : `http_${e}`;
  }
  const name = String(e?.name ?? '');
  const msg = String(e?.message ?? e ?? '');
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/i.test(msg)) return 'timeout';
  if (/fetch failed|network|ENOTFOUND|ECONN|socket/i.test(msg)) return 'network_error';
  return 'request_failed';
}

async function postJson(fetchFn, url, body, headers) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body: never surfaced */ }
  return { status: res.status, ok: res.ok, json };
}

/** The registry's own small validate issues array, each truncated to 200 chars (the only upstream
 *  text that leaves this module, and only from /v0.1/validate). */
function cleanIssues(json) {
  const raw = json?.issues;
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, REGISTRY_MAX_ISSUES).map((x) => {
    let s;
    if (typeof x === 'string') s = x;
    else if (x && typeof x === 'object') {
      const path = typeof x.path === 'string' ? x.path : Array.isArray(x.path) ? x.path.join('.') : '';
      const msg = typeof x.message === 'string' ? x.message : '';
      s = [path, msg].filter(Boolean).join(': ') || 'issue';
    } else s = String(x ?? 'issue');
    return s.replace(/\s+/g, ' ').trim().slice(0, REGISTRY_ISSUE_MAX_CHARS);
  });
}

function serverIdOf(json) {
  for (const v of [json?.server?.id, json?.server?.name, json?.server_id, json?.id, json?.name]) {
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200);
  }
  return null;
}

/** v54: the registry's publishedAt for a publish response, if it sent one (ISO 8601 string), else
 *  the local attempt time. Only a string that looks like a date is accepted — never raw text. */
export function publishedAtOf(json, fallback = null) {
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
  const cands = [
    json?.server?.publishedAt, json?.publishedAt, json?.published_at,
    json?.server?.meta?.publishedAt, json?.server?.meta?.['io.modelcontextprotocol.registry/official']?.publishedAt,
    json?.meta?.['io.modelcontextprotocol.registry/official']?.publishedAt, json?.meta?.publishedAt,
    json?.server?.meta?.['io.modelcontextprotocol.registry/official']?.updatedAt,
  ];
  for (const v of cands) if (typeof v === 'string' && ISO.test(v)) return v;
  return fallback;
}

/** Records one publish attempt in mcp_registry_publish and keeps only the last 10 rows. */
async function recordPublish(env, at, ok, steps) {
  if (!env?.DB) return;
  try {
    await env.DB.prepare(REGISTRY_PUBLISH_DDL).run();
    await env.DB.prepare('INSERT INTO mcp_registry_publish (at, ok, steps) VALUES (?, ?, ?)').bind(at, ok ? 1 : 0, JSON.stringify(steps)).run();
    await env.DB.prepare('DELETE FROM mcp_registry_publish WHERE id NOT IN (SELECT id FROM mcp_registry_publish ORDER BY id DESC LIMIT ?)').bind(REGISTRY_PUBLISH_KEEP).run();
  } catch { /* the publish result is already decided; the log is best effort */ }
}

/** The last publish attempt from D1, or null. Guarded: never throws. */
export async function lastPublish(env) {
  try {
    if (!env?.DB) return null;
    const row = await env.DB.prepare('SELECT at, ok, steps FROM mcp_registry_publish ORDER BY id DESC LIMIT 1').first();
    if (!row) return null;
    let steps = null;
    try { steps = row.steps ? JSON.parse(row.steps) : null; } catch { steps = null; }
    return { at: row.at ?? null, ok: row.ok === 1 || row.ok === true, steps };
  } catch {
    return null;
  }
}

/** v54: records ONE entry's last publish result (upsert by entry name) in mcp_registry_entries. */
async function recordEntryState(env, eo) {
  if (!env?.DB) return;
  try {
    await env.DB.prepare(REGISTRY_ENTRY_STATE_DDL).run();
    await env.DB.prepare(
      'INSERT INTO mcp_registry_entries (entry, name, version, ok, at, published_at, server_id, error_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT(entry) DO UPDATE SET name = excluded.name, version = excluded.version, ok = excluded.ok, at = excluded.at, published_at = excluded.published_at, server_id = excluded.server_id, error_class = excluded.error_class',
    ).bind(eo.entry, eo.name, eo.version, eo.ok ? 1 : 0, eo.at, eo.published_at ?? null, eo.publish?.server_id ?? null, eo.error_class ?? null).run();
  } catch { /* the publish result is already decided; the per-entry record is best effort */ }
}

/** v54: the last publish result per entry from mcp_registry_entries, keyed by entry name. Guarded:
 *  never throws (a missing table or a broken D1 is an empty object). */
export async function entryStates(env) {
  const out = {};
  try {
    if (!env?.DB) return out;
    for (const def of REGISTRY_ENTRIES) {
      const row = await env.DB.prepare('SELECT entry, name, version, ok, at, published_at, server_id, error_class FROM mcp_registry_entries WHERE entry = ?').bind(def.entry).first();
      if (row) {
        out[def.entry] = {
          entry: row.entry ?? def.entry,
          name: row.name ?? def.name,
          version: row.version ?? null,
          ok: row.ok === 1 || row.ok === true,
          at: row.at ?? null,
          published_at: row.published_at ?? null,
          server_id: row.server_id ?? null,
          error_class: row.error_class ?? null,
        };
      }
    }
  } catch { /* guarded */ }
  return out;
}

/** v54: one entry's publish attempt: fresh timestamp signature, /v0.1/auth/http -> token,
 *  /v0.1/validate, /v0.1/publish of manifest(version, entry). Never throws; class-only errors. */
async function publishEntry({ env, key, fetchFn, at, version, def }) {
  const eo = {
    entry: def.entry, name: def.name, ok: false, version,
    auth: null, validate: null, publish: null, published_at: null, at,
  };
  const finish = async (ok) => {
    eo.ok = ok;
    await recordPublish(env, at, ok ? 1 : 0, eo);
    await recordEntryState(env, eo);
    return eo;
  };
  let timestamp;
  let signed_timestamp;
  try {
    timestamp = formatRegistryTimestamp(at);
    signed_timestamp = await signTimestamp(key.pkcs8_b64, timestamp);
  } catch {
    eo.error_class = 'sign';
    return finish(false);
  }
  const body = manifest(version, def.entry);

  // 1) auth/http -> registry_token
  let token = null;
  try {
    const auth = await postJson(fetchFn, `${REGISTRY_BASE}${REGISTRY_AUTH_PATH}`, { domain: REGISTRY_DOMAIN, timestamp, signed_timestamp }, {});
    eo.auth = { status: auth.status };
    if (!auth.ok) {
      eo.auth.error_class = errorClass(auth.status);
      eo.error_class = 'auth';
      return finish(false);
    }
    token = extractRegistryToken(auth.json);
    if (!token) {
      eo.auth.error_class = 'no_token';
      eo.error_class = 'auth';
      return finish(false);
    }
    eo.auth.ok = true;
  } catch (e) {
    eo.auth = { status: 0, error_class: errorClass(e) };
    eo.error_class = 'auth';
    return finish(false);
  }

  // 2) validate (a preflight: a 404/405 means the registry has no validate step here, not a failure)
  try {
    const v = await postJson(fetchFn, `${REGISTRY_BASE}${REGISTRY_VALIDATE_PATH}`, body, { authorization: `Bearer ${token}` });
    const issues = cleanIssues(v.json);
    const valid = v.ok ? v.json?.valid !== false : null;
    eo.validate = { status: v.status, valid, issues };
    if (v.ok && v.json?.valid === false) {
      eo.error_class = 'validate';
      eo.publish = { skipped: true, reason: 'validate_failed' };
      return finish(false);
    }
  } catch (e) {
    eo.validate = { status: 0, valid: null, issues: [], error_class: errorClass(e) };
  }

  // 3) publish the manifest
  try {
    const p = await postJson(fetchFn, `${REGISTRY_BASE}${REGISTRY_PUBLISH_PATH}`, body, { authorization: `Bearer ${token}` });
    if (p.ok) {
      eo.publish = { status: p.status, server_id: serverIdOf(p.json) };
      eo.published_at = publishedAtOf(p.json, at);
      return finish(true);
    }
    eo.publish = { status: p.status, error_class: errorClass(p.status) };
    eo.error_class = 'publish';
  } catch (e) {
    eo.publish = { status: 0, error_class: errorClass(e) };
    eo.error_class = 'publish';
  }
  return finish(false);
}

/** v54: signs the current timestamp and publishes ONE named entry, a list of entries, or (no
 *  `entry`) every entry in REGISTRY_ENTRIES in sequence: each one runs /v0.1/auth/http ->
 *  registry_token, /v0.1/validate, /v0.1/publish with its own manifest. Never throws, never
 *  returns the private key or the token, class-only errors. A failure on one entry does not stop
 *  the next (each has its own result under `entries`); top-level ok is true only when every
 *  requested entry published. For a single-entry run the entry's fields are mirrored at the top
 *  level (name, auth, validate, publish, error_class) so v53-shaped callers keep working. */
export async function publish(env, { fetchImpl = null, now = () => new Date(), entry = null } = {}) {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const nowDate = now instanceof Date ? now : now();
  const at = new Date(nowDate instanceof Date ? nowDate.getTime() : Date.now()).toISOString();
  const version = BOARD_VERSION;
  const sel = normalizeEntryArg(entry);
  if (sel.error) {
    return {
      ok: false, version, error_class: 'unknown_entry', valid_entries: REGISTRY_ENTRY_NAMES.slice(),
      entries: [], published: 0, failed: 0, name: null, auth: null, validate: null, publish: null, at,
    };
  }
  const names = sel.entries;
  const multi = names.length > 1;
  const out = {
    ok: false, version, name: multi ? null : names[0], published: 0, failed: 0,
    entries: [], auth: null, validate: null, publish: null, at,
  };

  if (!env?.DB) {
    out.error_class = 'storage';
    return out;
  }
  let key;
  try {
    key = await ensureKey(env);
  } catch {
    out.error_class = 'storage';
    await recordPublish(env, at, 0, { ...out, entry: 'all', name: REGISTRY_ENTRY_NAMES.join(',') });
    return out;
  }

  for (const n of names) {
    const def = registryEntry(n);
    const eo = await publishEntry({ env, key, fetchFn, at, version, def });
    out.entries.push(eo);
  }
  out.published = out.entries.filter((e) => e.ok).length;
  out.failed = out.entries.length - out.published;
  out.ok = out.failed === 0 && out.entries.length > 0;
  if (!multi && out.entries.length === 1) {
    const eo = out.entries[0];
    out.name = eo.name;
    out.auth = eo.auth;
    out.validate = eo.validate;
    out.publish = eo.publish;
    out.published_at = eo.published_at ?? null;
    if (eo.error_class) out.error_class = eo.error_class;
  } else {
    const firstFail = out.entries.find((e) => !e.ok);
    if (firstFail) out.error_class = firstFail.error_class ?? 'publish';
  }
  return out;
}

/** HTTP status for a publish() result: 200 published, 400 bad/unknown entry, 503 storage
 *  unavailable, else 502. */
export function registryPublishHttpStatus(out) {
  if (out?.ok) return 200;
  if (out?.error_class === 'storage') return 503;
  if (out?.error_class === 'unknown_entry' || out?.error_class === 'bad_request') return 400;
  return 502;
}

/** GET /api/registry/status: everything about the listing EXCEPT the private key — the namespace,
 *  every entry (v54) with its manifest and its LAST PUBLISH RESULT (name, version, published_at,
 *  ok, at, server_id, error_class), the auth domain and marker URL, the public key the marker
 *  serves, the default entry's manifest and the last publish attempt. Never throws. */
export async function registryStatus(env) {
  const states = await entryStates(env);
  const entries = registryEntries(BOARD_VERSION).map((e) => ({
    entry: e.entry,
    name: e.name,
    title: e.title,
    description: e.description,
    manifest: e.manifest,
    last_publish: states[e.entry] ?? null,
  }));
  const out = {
    ok: true,
    version: BOARD_VERSION,
    namespace: REGISTRY_NAMESPACE,
    default_entry: REGISTRY_DEFAULT_ENTRY,
    entries,
    entries_published: entries.filter((e) => e.last_publish?.ok === true).length,
    auth_domain: REGISTRY_DOMAIN,
    auth_url: `${BOARD_CANONICAL_ORIGIN}${REGISTRY_MARKER_PATH}`,
    public_key_b64: MCP_REGISTRY_HTTP_PUBKEY,
    key_source: 'constant',
    auth_record: MCP_REGISTRY_AUTH_MARKER,
    key_created_at: null,
    manifest: manifest(BOARD_VERSION),
    last_publish: null,
  };
  try {
    const stored = await readStoredPub(env);
    if (stored) {
      out.public_key_b64 = stored.pub_b64;
      out.key_source = stored.source;
      out.auth_record = markerFor(stored.pub_b64);
      out.key_created_at = stored.created_at ?? null;
    }
  } catch {
    out.ok = false;
    out.error_class = 'storage';
  }
  out.last_publish = await lastPublish(env);
  return out;
}
