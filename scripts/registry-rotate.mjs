// scripts/registry-rotate.mjs — rotate the board's MCP Registry domain-verification key in ONE
// process and sign a fresh timestamp, keeping the private key in memory only.
//
// WHY THIS EXISTS
//   scripts/registry-publish.mjs signs with a private key PEM stored outside the repo. When no such
//   file is kept (the key is ephemeral), the only way to sign is: generate a new Ed25519 keypair,
//   put its raw 32-byte public key in worker/mcp.js (MCP_REGISTRY_HTTP_PUBKEY -> the marker served
//   at GET /.well-known/mcp-registry-auth), deploy the board, and sign a timestamp with the private
//   half — all in the same process, because the private half is never written to disk.
//
// ORDER MATTERS
//   1. node scripts/registry-rotate.mjs            # patches worker/mcp.js, prints the signed payload
//   2. deploy the board                            # the marker must be live BEFORE the registry fetches it
//   3. curl -fsS https://app-runway.automato.workers.dev/.well-known/mcp-registry-auth   # confirm it matches
//   4. POST the printed payload to https://registry.modelcontextprotocol.io/v0.1/auth/http
//   5. POST registry/server.json to https://registry.modelcontextprotocol.io/v0/publish with the token
//   Do 1-4 promptly: the registry only accepts a fresh timestamp. If it goes stale, run this again
//   (a new key means the old pubkey is replaced in worker/mcp.js, so redeploy before auth).
//
// USAGE
//   node scripts/registry-rotate.mjs [--file worker/mcp.js] [--domain app-runway.automato.workers.dev]
//                                    [--timestamp 2027-01-01T09:30:00Z] [--dry-run]
//   Prints JSON: {domain, timestamp, signed_timestamp} (the POST /v0.1/auth/http body) on stdout,
//   and a report line with the new public key on stderr. The private key is never printed or saved.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REGISTRY_DOMAIN, formatRegistryTimestamp, rawPublicKeyBase64, buildAuthPayload,
} from './registry-publish.mjs';

/** The exact line shape of the pubkey constant in worker/mcp.js (must match exactly once). */
export const PUBKEY_CONSTANT_RE = /export const MCP_REGISTRY_HTTP_PUBKEY = \[[^\]]*\]\.join\(''\);/;

/** The replacement line: the 44-char base64 raw public key in 12-char chunks (the file's style). */
export function pubkeyConstantLine(pubkeyBase64) {
  const key = Buffer.from(String(pubkeyBase64), 'base64');
  if (key.length !== 32) throw new Error(`pubkey must be 32 raw bytes, got ${key.length}`);
  const chunks = String(pubkeyBase64).match(/.{1,12}/g);
  const literals = chunks.map((c) => `'${c}'`).join(', ');
  return `export const MCP_REGISTRY_HTTP_PUBKEY = [${literals}].join('');`;
}

/** Pure part: generate a new Ed25519 keypair, build the patched source, sign the timestamp.
 *  The private key stays in this function's scope (used only to derive the pubkey and sign). */
export function rotateKeyPair({ source, domain = REGISTRY_DOMAIN, timestamp = null, now = () => new Date() } = {}) {
  if (typeof source !== 'string') throw new TypeError('rotateKeyPair: source text required');
  const hits = source.match(new RegExp(PUBKEY_CONSTANT_RE.source, 'g')) ?? [];
  if (hits.length !== 1) throw new Error(`expected exactly one MCP_REGISTRY_HTTP_PUBKEY constant line, found ${hits.length}`);
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubkey = rawPublicKeyBase64(privateKey);
  const line = pubkeyConstantLine(pubkey);
  const patchedSource = source.replace(PUBKEY_CONSTANT_RE, line);
  const ts = timestamp ? formatRegistryTimestamp(timestamp) : formatRegistryTimestamp(now());
  const payload = buildAuthPayload({ domain, timestamp: ts, privateKey });
  // self-check: the signature must verify against the pubkey written into the file
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(pubkey, 'base64')]);
  const ok = crypto.verify(null, Buffer.from(ts, 'utf8'),
    crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), Buffer.from(payload.signed_timestamp, 'hex'));
  if (!ok) throw new Error('self-check failed: the signature does not verify against the new public key');
  return { pubkey, line, patchedSource, timestamp: ts, payload };
}

export function parseArgs(argv = []) {
  const opts = { file: null, domain: REGISTRY_DOMAIN, timestamp: null, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === '--file') opts.file = take();
    else if (a === '--domain') opts.domain = take();
    else if (a === '--timestamp') opts.timestamp = take();
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown flag: ${a}`);
  }
  return opts;
}

const HELP = `registry-rotate — generate a new Ed25519 registry key in memory, patch worker/mcp.js, sign a fresh timestamp

  node scripts/registry-rotate.mjs [--file worker/mcp.js] [--domain ${REGISTRY_DOMAIN}]
                                   [--timestamp YYYY-MM-DDTHH:MM:SSZ] [--dry-run]

  The private key is never written to disk or printed. After running: deploy the board, confirm
  GET /.well-known/mcp-registry-auth serves the new pubkey, then POST the printed JSON body to
  https://registry.modelcontextprotocol.io/v0.1/auth/http within the freshness window.
`;

export async function main(argv = process.argv.slice(2), { now = () => new Date(), stdout = console.log, stderr = console.error } = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { stderr(String(e.message || e)); return 1; }
  if (opts.help) { stdout(HELP); return 0; }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const file = path.resolve(opts.file || path.join(here, '..', 'worker', 'mcp.js'));
    const source = fs.readFileSync(file, 'utf8');
    const r = rotateKeyPair({ source, domain: opts.domain, timestamp: opts.timestamp, now });
    if (!opts.dryRun) fs.writeFileSync(file, r.patchedSource);
    stdout(JSON.stringify(r.payload));
    stderr(`pubkey: ${r.pubkey}${opts.dryRun ? ' (dry run: file not written)' : ` (written to ${file})`}`);
    stderr(`next: deploy, confirm /.well-known/mcp-registry-auth serves this pubkey, then POST the JSON above to /v0.1/auth/http`);
    return 0;
  } catch (e) {
    stderr(String(e?.message || e));
    return 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; });
}
