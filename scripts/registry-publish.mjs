// scripts/registry-publish.mjs — sign a fresh timestamp and publish the board's /mcp to the
// Official MCP Registry (https://registry.modelcontextprotocol.io) over HTTP domain verification.
//
// HOW THE DOMAIN PROOF WORKS
//   The board serves its public half at
//     GET https://app-runway.automato.workers.dev/.well-known/mcp-registry-auth
//     -> "v=MCPv1; k=ed25519; p=<raw 32-byte Ed25519 public key, base64>\n"
//   (the constant MCP_REGISTRY_HTTP_PUBKEY in worker/mcp.js). The registry fetches that marker
//   when it receives a signed timestamp from the domain, checks the Ed25519 signature over the
//   timestamp string, and returns a short-lived registry_token. That token authorizes POST publish
//   of registry/server.json under the domain-verified namespace dev.workers.automato.app-runway.
//
// THE PRIVATE KEY IS NEVER IN THIS REPO
//   Keep the PEM outside the project tree (the repo is public) and pass its path in:
//     MCP_REGISTRY_KEY_PEM=/secure/path/key.pem node scripts/registry-publish.mjs
//   or
//     node scripts/registry-publish.mjs --key /secure/path/key.pem
//   The key is held in memory for the run only; nothing is written to disk.
//   Key rotation (only when the key is lost or retired): generate a new Ed25519 keypair, replace
//   MCP_REGISTRY_HTTP_PUBKEY in worker/mcp.js with the raw 32-byte public key in base64, deploy,
//   and confirm the marker is live before publishing.
//
// USAGE
//   Sign only (prints the JSON body for POST /v0.1/auth/http, signs the current UTC time):
//     node scripts/registry-publish.mjs --key key.pem
//     -> {"domain":"app-runway.automato.workers.dev","timestamp":"2027-01-01T09:30:00Z","signed_timestamp":"<128 hex>"}
//   Sign and publish (auth exchange, then POST registry/server.json):
//     node scripts/registry-publish.mjs --key key.pem --publish
//   Optional flags:
//     --timestamp 2027-01-01T09:30:00Z   sign a specific UTC timestamp (default: now; no milliseconds)
//     --domain <host>                    default app-runway.automato.workers.dev
//     --server-json <path>               default registry/server.json
//     --registry <base>                  default https://registry.modelcontextprotocol.io
//     --validate                         POST the server.json to /v0.1/validate first (online preflight
//                                        with the token) and print valid/issues before publishing
//   Exit code 0 on success, 1 on any failure (the failure text goes to stderr).
//
// NOTE: publishing the same version twice is rejected by the registry. Bump registry/server.json's
// version (and package.json / BOARD_VERSION, which tests keep equal) before re-publishing.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The board's domain: the host that serves /.well-known/mcp-registry-auth and the reverse-DNS
 *  namespace the registry publishes under (app-runway.automato.workers.dev -> dev.workers.automato.app-runway). */
export const REGISTRY_DOMAIN = 'app-runway.automato.workers.dev';
/** Official MCP Registry base URL (production). */
export const REGISTRY_BASE = 'https://registry.modelcontextprotocol.io';
/** Auth exchange: POST {domain, timestamp, signed_timestamp} -> {registry_token}. */
export const AUTH_HTTP_PATH = '/v0.1/auth/http';
/** Publish: POST server.json with Authorization: Bearer <registry_token>. */
export const PUBLISH_PATH = '/v0/publish';
/** Anonymous (or online, with a token) validation of a server.json body. */
export const VALIDATE_PATH = '/v0.1/validate';
/** Marker path served by the board; kept here only for documentation and error hints. */
export const MARKER_PATH = '/.well-known/mcp-registry-auth';

/** The timestamp string the registry accepts: UTC ISO 8601 with second precision, no milliseconds
 *  (e.g. 2027-01-01T09:30:00Z), which is exactly what the Ed25519 signature is computed over. */
export function formatRegistryTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) throw new TypeError('formatRegistryTimestamp: invalid date');
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Loads an Ed25519 private key from a PEM string/Buffer or an existing KeyObject. */
export function loadPrivateKey(key) {
  if (key instanceof crypto.KeyObject) {
    if (key.type !== 'private') throw new Error('the key object is not a private key');
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`the key is ${key.asymmetricKeyType}, not ed25519 (the marker says k=ed25519)`);
    return key;
  }
  const pem = Buffer.isBuffer(key) ? key : Buffer.from(String(key ?? ''), 'utf8');
  let obj;
  try {
    obj = crypto.createPrivateKey({ key: pem, format: 'pem' });
  } catch (e) {
    throw new Error(`cannot read the Ed25519 private key PEM: ${e.message}`);
  }
  if (obj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`the key is ${obj.asymmetricKeyType}, not ed25519 (the marker says k=ed25519)`);
  }
  return obj;
}

/** The raw 32-byte Ed25519 public key (base64) that matches a private key, the same encoding as
 *  MCP_REGISTRY_HTTP_PUBKEY in worker/mcp.js and the "p=" value in the marker. */
export function rawPublicKeyBase64(privateKey) {
  const key = loadPrivateKey(privateKey);
  const spki = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
  return Buffer.from(spki).subarray(-32).toString('base64');
}

/** Signs the timestamp string with the Ed25519 key: hex, 128 characters (Node uses null as the
 *  algorithm for Ed25519: the hash is part of the key's scheme). */
export function signTimestamp(privateKey, timestamp) {
  if (typeof timestamp !== 'string' || !timestamp) throw new TypeError('signTimestamp: timestamp string required');
  const key = loadPrivateKey(privateKey);
  return crypto.sign(null, Buffer.from(timestamp, 'utf8'), key).toString('hex');
}

/** The exact JSON body for POST /v0.1/auth/http. */
export function buildAuthPayload({ domain = REGISTRY_DOMAIN, timestamp, privateKey }) {
  if (!domain || typeof domain !== 'string') throw new TypeError('buildAuthPayload: domain required');
  if (!timestamp || typeof timestamp !== 'string') throw new TypeError('buildAuthPayload: timestamp required');
  const signed_timestamp = signTimestamp(privateKey, timestamp);
  return { domain, timestamp, signed_timestamp };
}

/** Exchanges the signed timestamp for a registry token. `fetchImpl` is injectable for tests. */
export async function exchangeHttpChallenge({
  fetchImpl = globalThis.fetch, registry = REGISTRY_BASE, authPath = AUTH_HTTP_PATH, payload,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('no fetch available (Node 18+ is required)');
  const url = `${String(registry).replace(/\/+$/, '')}${authPath}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`auth/http ${res.status}: ${text.slice(0, 600)}\n` +
      `hint: check that https://${payload.domain}${MARKER_PATH} serves ` +
      `"v=MCPv1; k=ed25519; p=<pubkey>", is reachable over HTTPS without a redirect, ` +
      `and that the pubkey matches the signing key and the timestamp is fresh.`);
  }
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`auth/http returned non-JSON: ${text.slice(0, 300)}`); }
  if (!json || typeof json.registry_token !== 'string' || !json.registry_token) {
    throw new Error(`auth/http response has no registry_token: ${text.slice(0, 300)}`);
  }
  return json;
}

/** Optional preflight: POST server.json to /v0.1/validate?online=true with the token. */
export async function validateServer({
  fetchImpl = globalThis.fetch, registry = REGISTRY_BASE, validatePath = VALIDATE_PATH,
  registryToken, serverJson,
} = {}) {
  const url = `${String(registry).replace(/\/+$/, '')}${validatePath}?online=true`;
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (registryToken) headers.authorization = `Bearer ${registryToken}`;
  const res = await fetchImpl(url, { method: 'POST', headers, body: serverJson });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, ok: res.ok, body: json, text };
}

/** POST registry/server.json to the publish endpoint with the token. */
export async function publishServer({
  fetchImpl = globalThis.fetch, registry = REGISTRY_BASE, publishPath = PUBLISH_PATH,
  registryToken, serverJson,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('no fetch available (Node 18+ is required)');
  if (!registryToken) throw new Error('publishServer: registryToken required');
  const url = `${String(registry).replace(/\/+$/, '')}${publishPath}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${registryToken}` },
    body: serverJson,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`publish ${res.status}: ${text.slice(0, 800)}\n` +
      `hint: the version in registry/server.json must be one the registry has not published yet; ` +
      `a duplicate version is rejected — bump the version and try again.`);
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* some responses may be empty */ }
  return { status: res.status, ok: res.ok, body: json, text };
}

/** Reads the server.json manifest to publish (default: registry/server.json in this repo). */
export function readServerJson(manifestPath) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = manifestPath || path.join(here, '..', 'registry', 'server.json');
  let raw = fs.readFileSync(file, 'utf8');
  const doc = JSON.parse(raw); // must be valid JSON before we send it
  // v54: registry/server.json carries the entries list; what is POSTed to the registry is ONE
  // entry's manifest, so the repo-only entries key is dropped here (the worker publishes each
  // entry from worker/registry.js manifest(version, entry)).
  if (doc && typeof doc === 'object' && 'entries' in doc) {
    delete doc.entries;
    raw = JSON.stringify(doc, null, 2) + '\n';
  }
  return { file, raw };
}

/** Parses argv (after the script name). Returns a plain options object. */
export function parseArgs(argv = []) {
  const opts = {
    keyPath: null, timestamp: null, domain: REGISTRY_DOMAIN, serverJson: null,
    registry: REGISTRY_BASE, publish: false, validate: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === '--key') opts.keyPath = take();
    else if (a === '--timestamp') opts.timestamp = take();
    else if (a === '--domain') opts.domain = take();
    else if (a === '--server-json') opts.serverJson = take();
    else if (a === '--registry') opts.registry = take();
    else if (a === '--publish') opts.publish = true;
    else if (a === '--validate') opts.validate = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  return opts;
}

const HELP = `registry-publish — sign a timestamp and publish the board's /mcp to the Official MCP Registry

  node scripts/registry-publish.mjs --key /secure/path/key.pem            # print the auth JSON body
  node scripts/registry-publish.mjs --key /secure/path/key.pem --publish  # auth, then publish server.json

  --key <pem>        Ed25519 private key PEM (or set MCP_REGISTRY_KEY_PEM to the path)
  --timestamp <iso>  UTC timestamp to sign, YYYY-MM-DDTHH:MM:SSZ (default: now)
  --domain <host>    default ${REGISTRY_DOMAIN}
  --server-json <p>  default registry/server.json
  --registry <base>  default ${REGISTRY_BASE}
  --validate         run the online preflight (/v0.1/validate?online=true) before publishing
  --publish          exchange the challenge, then POST the manifest to ${PUBLISH_PATH}

The private key is read from the file at --key (or MCP_REGISTRY_KEY_PEM) and never leaves memory.
`;

/** Full flow: sign -> (print) -> auth/http -> (validate) -> publish. Returns a report object. */
export async function run({
  keyPem, keyPath, domain = REGISTRY_DOMAIN, timestamp = null, registry = REGISTRY_BASE,
  serverJsonPath = null, publish = false, validate = false, fetchImpl = globalThis.fetch, now = () => new Date(),
} = {}) {
  const pem = keyPem ?? (keyPath ? fs.readFileSync(keyPath, 'utf8') : null);
  if (!pem) throw new Error('no private key: pass --key <path> or set MCP_REGISTRY_KEY_PEM');
  const key = loadPrivateKey(pem);
  const ts = timestamp ? formatRegistryTimestamp(timestamp) : formatRegistryTimestamp(now());
  const pubkey = rawPublicKeyBase64(key);
  const payload = buildAuthPayload({ domain, timestamp: ts, privateKey: key });
  const report = { pubkey, payload, published: false };
  if (!publish) return report;

  const manifest = readServerJson(serverJsonPath);
  report.manifest = { file: manifest.file, name: JSON.parse(manifest.raw).name, version: JSON.parse(manifest.raw).version };
  const auth = await exchangeHttpChallenge({ fetchImpl, registry, payload });
  report.tokenReceived = true;
  if (validate) report.validation = await validateServer({ fetchImpl, registry, registryToken: auth.registry_token, serverJson: manifest.raw });
  const published = await publishServer({ fetchImpl, registry, registryToken: auth.registry_token, serverJson: manifest.raw });
  report.published = true;
  report.status = published.status;
  report.response = published.body ?? published.text;
  return report;
}

/** CLI entry point. Returns the process exit code. */
export async function main(argv = process.argv.slice(2), deps = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(String(e.message || e)); return 1; }
  if (opts.help) { console.log(HELP); return 0; }
  const keyPath = opts.keyPath || process.env.MCP_REGISTRY_KEY_PEM || null;
  try {
    const report = await run({
      keyPath, domain: opts.domain, timestamp: opts.timestamp, registry: opts.registry,
      serverJsonPath: opts.serverJson, publish: opts.publish, validate: opts.validate, ...deps,
    });
    if (!report.published) {
      console.log(JSON.stringify(report.payload));
      console.error(`pubkey: ${report.pubkey}`);
      console.error(`POST to ${String(opts.registry).replace(/\/+$/, '')}${AUTH_HTTP_PATH}, or re-run with --publish`);
      return 0;
    }
    console.log(JSON.stringify({ pubkey: report.pubkey, manifest: report.manifest, status: report.status, response: report.response }, null, 2));
    return 0;
  } catch (e) {
    console.error(String(e?.message || e));
    return 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; });
}
