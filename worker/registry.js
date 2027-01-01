// worker/registry.js — v44: publish the board's /mcp to the Official MCP Registry from inside the
// worker.
//
// The registry's HTTP domain auth (modelcontextprotocol/registry, internal/api/handlers/v0/auth/
// common.go) only accepts an Ed25519 signature over an RFC3339 timestamp within ±15 seconds of the
// request, so a signed payload cannot be prepared ahead of time: the worker has to sign and POST at
// call time. This module does that:
//
//   1. KEYPAIR — lazily generated with WebCrypto (crypto.subtle.generateKey({name:'Ed25519'}, true,
//      ['sign','verify'])). The raw 32-byte public key and the pkcs8 private key are stored base64 in
//      D1 (table registry_key, one row, id = 1). The private key is never logged, returned or put in
//      any response — the only things that leave this module are the public marker, the signature
//      and a compact {ok, stage, status, detail}.
//   2. MARKER — registryAuthMarker(env) serves "v=MCPv1; k=ed25519; p=<base64 raw pubkey>\n" from
//      storage when a key exists, otherwise the MCP_REGISTRY_AUTH_MARKER fallback constant from
//      worker/mcp.js.
//   3. PUBLISH — publishToRegistry(env) signs the current UTC timestamp (RFC3339, second precision,
//      "YYYY-MM-DDTHH:MM:SSZ", the timestamp string alone as UTF-8 bytes — the legacy HTTP proof has
//      no domain prefix), hex-encodes the 64-byte signature, POSTs {domain, timestamp,
//      signed_timestamp} to /v0.1/auth/http (retrying /v0/auth/http on 404), reads the token
//      (registry_token / token / access_token), then POSTs the registry/server.json manifest to
//      /v0.1/publish with Authorization: Bearer <token> (retrying /v0/publish on 404).
//   4. RATE LIMIT — last_attempt is stored in registry_key; a second publish within 60 seconds is
//      refused with stage "rate_limit", status 429.

import {
  BOARD_CANONICAL_ORIGIN, BOARD_DISPLAY_NAME, BOARD_VERSION,
  MCP_REGISTRY_AUTH_MARKER, mcpEndpointUrl,
} from './mcp.js';

export const REGISTRY_DOMAIN = 'app-runway.automato.workers.dev';
export const REGISTRY_BASE = 'https://registry.modelcontextprotocol.io';
export const REGISTRY_AUTH_PATHS = ['/v0.1/auth/http', '/v0/auth/http'];
export const REGISTRY_PUBLISH_PATHS = ['/v0.1/publish', '/v0/publish'];
export const REGISTRY_MARKER_PATH = '/.well-known/mcp-registry-auth';
export const REGISTRY_RATE_LIMIT_MS = 60000;
export const REGISTRY_REPO_URL = 'https://github.com/automato-live/price-board';
export const REGISTRY_SERVER_NAME = 'dev.workers.automato.app-runway/price-board';
export const REGISTRY_DESCRIPTION =
  'Venice/OpenRouter/AntSeed/Surplus/DeepInfra inference prices, daily diffs, cost estimator.';

/** The exact object POSTed to /publish — kept equal to registry/server.json by test/v44.test.mjs.
 *  version follows BOARD_VERSION, so a version bump moves the manifest with the board. */
export const REGISTRY_SERVER_JSON = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
  name: REGISTRY_SERVER_NAME,
  title: BOARD_DISPLAY_NAME,
  description: REGISTRY_DESCRIPTION,
  version: BOARD_VERSION,
  websiteUrl: BOARD_CANONICAL_ORIGIN,
  repository: { url: REGISTRY_REPO_URL, source: 'github' },
  remotes: [{ type: 'streamable-http', url: mcpEndpointUrl(BOARD_CANONICAL_ORIGIN) }],
};

/** D1 table for the worker's own registry keypair. One row, id = 1. */
export const REGISTRY_KEY_DDL =
  'CREATE TABLE IF NOT EXISTS registry_key (id INTEGER PRIMARY KEY, pubkey TEXT NOT NULL, privkey TEXT NOT NULL, created_at TEXT NOT NULL, last_attempt TEXT)';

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

/** RFC3339 UTC without milliseconds: "YYYY-MM-DDTHH:MM:SSZ" — the exact string that is signed. */
export function formatRegistryTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw new TypeError('formatRegistryTimestamp: invalid date');
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function ensureRegistryTable(env) {
  await env.DB.prepare(REGISTRY_KEY_DDL).run();
  // A table created before last_attempt existed: add the column, ignore "duplicate column".
  try { await env.DB.prepare('ALTER TABLE registry_key ADD COLUMN last_attempt TEXT').run(); } catch { /* already there */ }
}

async function readRegistryRow(env) {
  const row = await env.DB.prepare('SELECT pubkey, privkey, last_attempt FROM registry_key WHERE id = 1').first();
  return row ?? null;
}

/** The domain-verification marker: from storage when a key exists, otherwise the constant. Never throws. */
export async function registryAuthMarker(env) {
  try {
    if (env?.DB) {
      const row = await readRegistryRow(env);
      if (row && isRawEd25519Pubkey(row.pubkey)) return `v=MCPv1; k=ed25519; p=${row.pubkey}\n`;
    }
  } catch { /* no table yet or no DB: fall back to the constant */ }
  return MCP_REGISTRY_AUTH_MARKER;
}

/** Imports the stored pkcs8 private key (base64) for signing. */
async function importRegistryPrivateKey(privkeyB64) {
  const bytes = base64ToBytes(privkeyB64);
  return await crypto.subtle.importKey('pkcs8', bytes, { name: 'Ed25519' }, false, ['sign']);
}

/** Loads the stored keypair, or generates and stores one on first use. Returns
 *  { pubkey, privateKey, lastAttempt, created }. The private key stays in memory. */
export async function ensureRegistryKey(env) {
  if (!env?.DB) throw new Error('no database bound');
  await ensureRegistryTable(env);
  const existing = await readRegistryRow(env);
  if (existing && isRawEd25519Pubkey(existing.pubkey) && typeof existing.privkey === 'string' && existing.privkey) {
    const privateKey = await importRegistryPrivateKey(existing.privkey);
    return { pubkey: existing.pubkey, privateKey, lastAttempt: existing.last_attempt ?? null, created: false };
  }
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const pubkey = bytesToBase64(rawPub);
  const privkey = bytesToBase64(pkcs8);
  const at = new Date().toISOString();
  await env.DB.prepare('INSERT OR IGNORE INTO registry_key (id, pubkey, privkey, created_at, last_attempt) VALUES (1, ?, ?, ?, NULL)')
    .bind(pubkey, privkey, at).run();
  // Re-read: a concurrent first call may have inserted its own key first. Sign with whatever is
  // stored, so the signature always matches the marker the registry fetches.
  const stored = await readRegistryRow(env);
  if (stored && isRawEd25519Pubkey(stored.pubkey) && typeof stored.privkey === 'string' && stored.privkey) {
    const privateKey = await importRegistryPrivateKey(stored.privkey);
    return { pubkey: stored.pubkey, privateKey, lastAttempt: stored.last_attempt ?? null, created: stored.pubkey === pubkey };
  }
  return { pubkey, privateKey: pair.privateKey, lastAttempt: null, created: true };
}

/** Signs the timestamp string alone (UTF-8, no domain prefix) with Ed25519; hex, 128 chars. */
export async function signRegistryTimestamp(privateKey, timestamp) {
  if (typeof timestamp !== 'string' || !timestamp) throw new TypeError('signRegistryTimestamp: timestamp string required');
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, ENC.encode(timestamp));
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

function compactDetail(value, secrets) {
  let s = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  s = String(s).replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) s = s.split(secret).join('[redacted]');
  }
  return s.slice(0, 200);
}

async function postJson(fetchFn, url, body, headers) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, ok: res.ok, json, text };
}

/** Signs the current timestamp and publishes the board's manifest to the Official MCP Registry.
 *  Returns exactly { ok, stage, status, detail } — never the private key, never the token.
 *  Rate limit: a second call within REGISTRY_RATE_LIMIT_MS returns stage "rate_limit", status 429. */
export async function publishToRegistry(env, { fetchImpl = null, now = () => new Date() } = {}) {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  if (!env?.DB) return { ok: false, stage: 'storage', status: 503, detail: 'no database bound' };

  const nowDate = now instanceof Date ? now : now();
  const nowMs = nowDate.getTime();
  const nowIso = new Date(nowMs).toISOString();

  let key;
  try {
    key = await ensureRegistryKey(env);
  } catch (e) {
    return { ok: false, stage: 'storage', status: 503, detail: compactDetail(String(e?.message ?? e), []) };
  }

  // Rate limit: refuse a second attempt within 60 seconds.
  const lastMs = key.lastAttempt ? Date.parse(key.lastAttempt) : NaN;
  if (Number.isFinite(lastMs) && nowMs - lastMs < REGISTRY_RATE_LIMIT_MS) {
    const wait = Math.max(1, Math.ceil((REGISTRY_RATE_LIMIT_MS - (nowMs - lastMs)) / 1000));
    return { ok: false, stage: 'rate_limit', status: 429, detail: `last attempt ${Math.max(0, Math.round((nowMs - lastMs) / 1000))}s ago; retry in ${wait}s` };
  }
  try {
    await env.DB.prepare('UPDATE registry_key SET last_attempt = ? WHERE id = 1').bind(nowIso).run();
  } catch { /* the attempt is still recorded in the response; rate limit is best effort on write error */ }

  const timestamp = formatRegistryTimestamp(nowDate);
  let signed_timestamp;
  try {
    signed_timestamp = await signRegistryTimestamp(key.privateKey, timestamp);
  } catch (e) {
    return { ok: false, stage: 'sign', status: 500, detail: compactDetail(String(e?.message ?? e), []) };
  }
  const authBody = { domain: REGISTRY_DOMAIN, timestamp, signed_timestamp };

  // 1) auth/http -> token (fall back to /v0/auth/http on 404)
  let auth = null;
  let authIndex = 0;
  try {
    for (let i = 0; i < REGISTRY_AUTH_PATHS.length; i++) {
      const r = await postJson(fetchFn, `${REGISTRY_BASE}${REGISTRY_AUTH_PATHS[i]}`, authBody, {});
      auth = r;
      authIndex = i;
      if (r.status !== 404) break;
    }
  } catch (e) {
    return { ok: false, stage: 'auth', status: 0, detail: compactDetail(`auth request failed: ${String(e?.message ?? e)}`, []) };
  }
  if (auth.status === 404) {
    return { ok: false, stage: 'auth', status: 404, detail: 'auth endpoint not found on /v0.1 or /v0' };
  }
  if (!auth.ok) {
    return { ok: false, stage: 'auth', status: auth.status, detail: compactDetail(auth.json?.error ?? auth.json?.message ?? auth.text ?? 'auth failed', []) };
  }
  const token = extractRegistryToken(auth.json);
  if (!token) {
    return { ok: false, stage: 'auth', status: auth.status, detail: 'auth response carried no token' };
  }

  // 2) publish the manifest (fall back to /v0/publish on 404)
  let pub = null;
  try {
    for (let i = authIndex; i < REGISTRY_PUBLISH_PATHS.length; i++) {
      const r = await postJson(fetchFn, `${REGISTRY_BASE}${REGISTRY_PUBLISH_PATHS[i]}`, REGISTRY_SERVER_JSON, { authorization: `Bearer ${token}` });
      pub = r;
      if (r.status !== 404) break;
    }
  } catch (e) {
    return { ok: false, stage: 'publish', status: 0, detail: compactDetail(`publish request failed: ${String(e?.message ?? e)}`, [token]) };
  }
  if (!pub.ok) {
    const detail = compactDetail(pub.json?.error ?? pub.json?.message ?? pub.text ?? 'publish failed', [token]);
    return { ok: false, stage: 'publish', status: pub.status, detail };
  }
  const detail = compactDetail(
    pub.json?.status ?? pub.json?.message ?? `published ${REGISTRY_SERVER_NAME}@${REGISTRY_SERVER_JSON.version}`,
    [token],
  );
  return { ok: true, stage: 'publish', status: pub.status, detail };
}

/** HTTP status for a publishToRegistry() result: 429 rate limit, 200 success, 502 upstream failure,
 *  503 storage unavailable. */
export function registryPublishHttpStatus(out) {
  if (out?.ok) return 200;
  if (out?.status === 429) return 429;
  if (out?.stage === 'storage') return 503;
  return 502;
}
