// test/registry-publish.test.mjs — scripts/registry-publish.mjs, the helper that signs a fresh
// UTC timestamp with the board's Ed25519 registry key and publishes registry/server.json to the
// Official MCP Registry over HTTP domain verification.
//
// No network and no real key here: every test uses a throwaway Ed25519 keypair generated in memory
// and a stub fetch. What is checked: the timestamp format (second precision, Z, no milliseconds),
// the signature (128 hex chars, verifies against the public key, and the raw 32-byte public key is
// the same encoding the board serves at /.well-known/mcp-registry-auth), the exact auth payload
// ({domain, timestamp, signed_timestamp}), the auth exchange and publish requests (URLs, method,
// headers, body = registry/server.json verbatim), and the --publish plumbing.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REGISTRY_DOMAIN, REGISTRY_BASE, AUTH_HTTP_PATH, PUBLISH_PATH, VALIDATE_PATH, MARKER_PATH,
  formatRegistryTimestamp, loadPrivateKey, rawPublicKeyBase64, signTimestamp, buildAuthPayload,
  exchangeHttpChallenge, validateServer, publishServer, readServerJson, parseArgs, run, main,
} from '../scripts/registry-publish.mjs';
import { MCP_REGISTRY_HTTP_PUBKEY, MCP_REGISTRY_AUTH_MARKER } from '../worker/mcp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// a throwaway keypair for the whole file (never the board's key)
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PRIVATE_PEM = privateKey.export({ format: 'pem', type: 'pkcs8' });
const RAW_PUB = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const RAW_PUB_B64 = Buffer.from(RAW_PUB).toString('base64');
// the real pubkey constant line in worker/mcp.js, for rotate tests on copies
const MCP_SRC = fs.readFileSync(path.join(root, 'worker', 'mcp.js'), 'utf8');
const MCP_REGISTRY_HTTP_PUBKEY_LINE =
  (MCP_SRC.match(/export const MCP_REGISTRY_HTTP_PUBKEY = \[[^\]]*\]\.join\(''\);/) ?? [''])[0];

const stubFetch = (handler) => {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
    return handler({ url: String(url), init, call: calls.length });
  };
  fn.calls = calls;
  return fn;
};
const jsonRes = (status, obj) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj) });

await test('constants: the board domain, the registry base and the three registry endpoints', async () => {
  assert.equal(REGISTRY_DOMAIN, 'app-runway.automato.workers.dev');
  assert.equal(REGISTRY_BASE, 'https://registry.modelcontextprotocol.io');
  assert.equal(AUTH_HTTP_PATH, '/v0.1/auth/http');
  assert.equal(PUBLISH_PATH, '/v0/publish');
  assert.equal(VALIDATE_PATH, '/v0.1/validate');
  assert.equal(MARKER_PATH, '/.well-known/mcp-registry-auth');
  // the domain is the host the board serves its marker on (canonical board origin)
  assert.equal(MCP_REGISTRY_AUTH_MARKER, `v=MCPv1; k=ed25519; p=${MCP_REGISTRY_HTTP_PUBKEY}\n`);
  assert.equal(Buffer.from(MCP_REGISTRY_HTTP_PUBKEY, 'base64').length, 32, 'board marker carries a raw 32-byte key');
});

await test('formatRegistryTimestamp: UTC ISO 8601 with second precision, no milliseconds, trailing Z', async () => {
  const s = formatRegistryTimestamp(new Date('2027-01-01T09:30:00.987Z'));
  assert.equal(s, '2027-01-01T09:30:00Z');
  assert.match(s, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(!s.includes('.'), 'no milliseconds');
  assert.equal(formatRegistryTimestamp(new Date(0)), '1970-01-01T00:00:00Z');
  // a fresh "now" is well-formed too and parses back to the same second
  const now = formatRegistryTimestamp();
  assert.match(now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'), now);
  assert.throws(() => formatRegistryTimestamp('not a date'), /invalid date/);
});

await test('loadPrivateKey: accepts a PEM string, a Buffer and a KeyObject; rejects a non-ed25519 key', async () => {
  assert.equal(loadPrivateKey(PRIVATE_PEM).asymmetricKeyType, 'ed25519');
  assert.equal(loadPrivateKey(PRIVATE_PEM).type, 'private');
  assert.equal(loadPrivateKey(Buffer.from(PRIVATE_PEM, 'utf8')).asymmetricKeyType, 'ed25519');
  assert.equal(loadPrivateKey(privateKey).asymmetricKeyType, 'ed25519');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ format: 'pem', type: 'pkcs8' });
  assert.throws(() => loadPrivateKey(rsa), /not ed25519/);
  assert.throws(() => loadPrivateKey('garbage'), /cannot read the Ed25519 private key PEM/);
});

await test('rawPublicKeyBase64: the raw 32-byte Ed25519 public key, same encoding as the board marker', async () => {
  const b64 = rawPublicKeyBase64(PRIVATE_PEM);
  assert.equal(b64, RAW_PUB_B64);
  assert.equal(Buffer.from(b64, 'base64').length, 32);
  assert.equal(Buffer.from(b64, 'base64').toString('base64'), b64, 'canonical base64');
  // the board's own constant is a raw 32-byte key, so a signed timestamp from the matching key
  // would verify against it (the private half is never in this repo)
  assert.equal(typeof MCP_REGISTRY_HTTP_PUBKEY, 'string');
  const marker = `v=MCPv1; k=ed25519; p=${b64}\n`;
  assert.match(marker, /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/]{43}=\n$/);
});

await test('signTimestamp: Ed25519 over the exact timestamp string, hex, 128 chars, verifies', async () => {
  const ts = '2027-01-01T09:30:00Z';
  const sig = signTimestamp(PRIVATE_PEM, ts);
  assert.match(sig, /^[0-9a-f]{128}$/);
  assert.equal(sig.length, 128);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), RAW_PUB]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, Buffer.from(ts, 'utf8'), pub, Buffer.from(sig, 'hex')), true);
  // signing a different timestamp gives a different signature
  assert.notEqual(signTimestamp(PRIVATE_PEM, '2027-01-01T09:30:01Z'), sig);
  assert.throws(() => signTimestamp(PRIVATE_PEM, ''), /timestamp string required/);
});

await test('buildAuthPayload: exactly {domain, timestamp, signed_timestamp}, the body for POST /v0.1/auth/http', async () => {
  const ts = '2027-01-01T09:30:00Z';
  const p = buildAuthPayload({ timestamp: ts, privateKey: PRIVATE_PEM });
  assert.deepEqual(Object.keys(p), ['domain', 'timestamp', 'signed_timestamp']);
  assert.equal(p.domain, REGISTRY_DOMAIN);
  assert.equal(p.timestamp, ts);
  assert.match(p.signed_timestamp, /^[0-9a-f]{128}$/);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), RAW_PUB]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, Buffer.from(p.timestamp, 'utf8'), pub, Buffer.from(p.signed_timestamp, 'hex')), true);
  const custom = buildAuthPayload({ domain: 'example.com', timestamp: ts, privateKey: PRIVATE_PEM });
  assert.equal(custom.domain, 'example.com');
  assert.throws(() => buildAuthPayload({ domain: '', timestamp: ts, privateKey: PRIVATE_PEM }), /domain required/);
  assert.throws(() => buildAuthPayload({ timestamp: '', privateKey: PRIVATE_PEM }), /timestamp required/);
});

await test('exchangeHttpChallenge: POSTs the payload as JSON to /v0.1/auth/http and returns the registry_token', async () => {
  const payload = buildAuthPayload({ timestamp: '2027-01-01T09:30:00Z', privateKey: PRIVATE_PEM });
  const fetchImpl = stubFetch(() => jsonRes(200, { registry_token: 'tok_abc', expires_at: '2027-01-01T10:00:00Z' }));
  const out = await exchangeHttpChallenge({ fetchImpl, payload });
  assert.equal(out.registry_token, 'tok_abc');
  assert.equal(fetchImpl.calls.length, 1);
  const c = fetchImpl.calls[0];
  assert.equal(c.url, 'https://registry.modelcontextprotocol.io/v0.1/auth/http');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(c.body), payload);
  // trailing slash on the registry base is tolerated; a custom base is honoured
  const f2 = stubFetch(() => jsonRes(200, { registry_token: 't' }));
  await exchangeHttpChallenge({ fetchImpl: f2, registry: 'https://staging.registry.modelcontextprotocol.io/', payload });
  assert.equal(f2.calls[0].url, 'https://staging.registry.modelcontextprotocol.io/v0.1/auth/http');
});

await test('exchangeHttpChallenge: a refusal throws with the status and a marker hint; a tokenless body throws', async () => {
  const payload = buildAuthPayload({ timestamp: '2027-01-01T09:30:00Z', privateKey: PRIVATE_PEM });
  const refuse = stubFetch(() => ({ ok: false, status: 401, text: async () => '{"detail":"HTTP authentication failed"}' }));
  await assert.rejects(() => exchangeHttpChallenge({ fetchImpl: refuse, payload }), (e) => {
    assert.match(e.message, /auth\/http 401/);
    assert.match(e.message, /\.well-known\/mcp-registry-auth/);
    assert.match(e.message, /k=ed25519/);
    return true;
  });
  const noToken = stubFetch(() => jsonRes(200, { ok: true }));
  await assert.rejects(() => exchangeHttpChallenge({ fetchImpl: noToken, payload }), /no registry_token/);
});

await test('publishServer: POSTs registry/server.json verbatim with Bearer token to /v0/publish', async () => {
  const { raw } = readServerJson();
  const fetchImpl = stubFetch(() => jsonRes(200, { server: { name: 'dev.workers.automato.app-runway/price-board' }, _meta: {} }));
  const out = await publishServer({ fetchImpl, registryToken: 'tok_abc', serverJson: raw });
  assert.equal(out.status, 200);
  assert.equal(out.ok, true);
  assert.equal(fetchImpl.calls.length, 1);
  const c = fetchImpl.calls[0];
  assert.equal(c.url, 'https://registry.modelcontextprotocol.io/v0/publish');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers['content-type'], 'application/json');
  assert.equal(c.headers.authorization, 'Bearer tok_abc');
  assert.equal(c.body, raw, 'the manifest is sent verbatim');
  assert.deepEqual(JSON.parse(c.body), JSON.parse(raw));
  await assert.rejects(() => publishServer({ fetchImpl, registryToken: '', serverJson: raw }), /registryToken required/);
  const dup = stubFetch(() => ({ ok: false, status: 400, text: async () => '{"detail":"version already exists"}' }));
  await assert.rejects(() => publishServer({ fetchImpl: dup, registryToken: 't', serverJson: raw }), /publish 400[\s\S]*version/);
});

await test('validateServer: optional online preflight POSTs the manifest to /v0.1/validate?online=true with the token', async () => {
  const { raw } = readServerJson();
  const fetchImpl = stubFetch(() => jsonRes(200, { valid: true, online: true, issues: [] }));
  const out = await validateServer({ fetchImpl, registryToken: 'tok_abc', serverJson: raw });
  assert.equal(out.status, 200);
  assert.equal(out.body.valid, true);
  const c = fetchImpl.calls[0];
  assert.equal(c.url, 'https://registry.modelcontextprotocol.io/v0.1/validate?online=true');
  assert.equal(c.headers.authorization, 'Bearer tok_abc');
  assert.equal(c.body, raw);
});

await test('readServerJson: defaults to registry/server.json, valid JSON, the board manifest', async () => {
  const { file, raw } = readServerJson();
  assert.equal(file, path.join(root, 'registry', 'server.json'));
  const doc = JSON.parse(raw);
  assert.equal(doc.name, 'dev.workers.automato.app-runway/price-board');
  assert.equal(doc.version, PKG.version);
  assert.equal(doc.remotes[0].url, 'https://app-runway.automato.workers.dev/mcp');
  assert.ok(!raw.toLowerCase().includes('private key') && !raw.includes('signed_timestamp'), 'no key material in the manifest');
});

await test('parseArgs: flags and values; unknown flag and missing value throw; --help is recognised', async () => {
  const o = parseArgs(['--key', '/k.pem', '--timestamp', '2027-01-01T09:30:00Z', '--publish', '--validate', '--domain', 'x.example', '--registry', 'https://r.example', '--server-json', 's.json']);
  assert.deepEqual(o, {
    keyPath: '/k.pem', timestamp: '2027-01-01T09:30:00Z', domain: 'x.example', serverJson: 's.json',
    registry: 'https://r.example', publish: true, validate: true, help: false,
  });
  const d = parseArgs([]);
  assert.equal(d.domain, REGISTRY_DOMAIN);
  assert.equal(d.registry, REGISTRY_BASE);
  assert.equal(d.publish, false);
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() => parseArgs(['--bogus']), /unknown flag: --bogus/);
  assert.throws(() => parseArgs(['--key']), /missing value for --key/);
  assert.throws(() => parseArgs(['--key', '--publish']), /missing value for --key/);
});

await test('run (sign only): returns the payload and the matching raw public key, never calls fetch', async () => {
  let called = 0;
  const fetchImpl = async () => { called++; return jsonRes(200, {}); };
  const r = await run({ keyPem: PRIVATE_PEM, now: () => new Date('2027-01-01T09:30:00.555Z'), fetchImpl });
  assert.equal(r.published, false);
  assert.equal(called, 0);
  assert.equal(r.pubkey, RAW_PUB_B64);
  assert.deepEqual(Object.keys(r.payload), ['domain', 'timestamp', 'signed_timestamp']);
  assert.equal(r.payload.timestamp, '2027-01-01T09:30:00Z');
  assert.match(r.payload.signed_timestamp, /^[0-9a-f]{128}$/);
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), RAW_PUB]);
  const pub = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, Buffer.from(r.payload.timestamp, 'utf8'), pub, Buffer.from(r.payload.signed_timestamp, 'hex')), true);
  await assert.rejects(() => run({ now: () => new Date() }), /no private key/);
});

await test('run --publish: auth exchange first, then publish with that token, body = manifest', async () => {
  const fetchImpl = stubFetch(({ call }) => call === 1
    ? jsonRes(200, { registry_token: 'tok_xyz' })
    : jsonRes(200, { server: { name: 'dev.workers.automato.app-runway/price-board', version: PKG.version }, _meta: {} }));
  const r = await run({ keyPem: PRIVATE_PEM, publish: true, now: () => new Date('2027-01-01T09:30:00Z'), fetchImpl });
  assert.equal(r.published, true);
  assert.equal(r.status, 200);
  assert.equal(r.tokenReceived, true);
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(fetchImpl.calls[0].url, `${REGISTRY_BASE}${AUTH_HTTP_PATH}`);
  assert.equal(fetchImpl.calls[1].url, `${REGISTRY_BASE}${PUBLISH_PATH}`);
  const sent = JSON.parse(fetchImpl.calls[0].body);
  assert.equal(sent.domain, REGISTRY_DOMAIN);
  assert.equal(sent.timestamp, '2027-01-01T09:30:00Z');
  assert.equal(crypto.verify(null, Buffer.from('2027-01-01T09:30:00Z', 'utf8'),
    crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), RAW_PUB]), format: 'der', type: 'spki' }),
    Buffer.from(sent.signed_timestamp, 'hex')), true);
  assert.equal(fetchImpl.calls[1].headers.authorization, 'Bearer tok_xyz');
  // v54: registry/server.json carries the entries list; the posted body is the manifest without it
  const posted = JSON.parse(fetchImpl.calls[1].body);
  assert.equal('entries' in posted, false, 'the repo-only entries list is not posted');
  assert.deepEqual(posted, (({ entries, ...rest }) => rest)(JSON.parse(fs.readFileSync(path.join(root, 'registry', 'server.json'), 'utf8'))));
  assert.equal(r.manifest.name, 'dev.workers.automato.app-runway/price-board');
  assert.equal(r.manifest.version, PKG.version);
  // --validate adds a preflight between auth and publish
  const f2 = stubFetch(({ call }) => call === 1 ? jsonRes(200, { registry_token: 'tok_xyz' })
    : call === 2 ? jsonRes(200, { valid: true, online: true, issues: [] }) : jsonRes(200, { server: {} }));
  const r2 = await run({ keyPem: PRIVATE_PEM, publish: true, validate: true, timestamp: '2027-01-01T09:30:00Z', fetchImpl: f2 });
  assert.equal(f2.calls.length, 3);
  assert.equal(f2.calls[1].url, `${REGISTRY_BASE}${VALIDATE_PATH}?online=true`);
  assert.equal(r2.validation.body.valid, true);
});

await test('main: prints the auth payload JSON in sign mode; returns 1 without a key; --help returns 0', async () => {
  const logs = []; const errs = [];
  const oldLog = console.log; const oldErr = console.error;
  const oldKey = process.env.MCP_REGISTRY_KEY_PEM;
  try {
    console.log = (...a) => logs.push(a.join(' '));
    console.error = (...a) => errs.push(a.join(' '));
    // key from env
    delete process.env.MCP_REGISTRY_KEY_PEM;
    assert.equal(await main([], { now: () => new Date('2027-01-01T09:30:00Z') }), 1, 'no key -> exit 1');
    assert.match(errs[errs.length - 1], /no private key/);
    // a key file outside the repo (temp dir), like the real workflow
    const tmp = path.join(process.env.TMPDIR || '/tmp', `registry-test-${process.pid}.pem`);
    fs.writeFileSync(tmp, PRIVATE_PEM, { mode: 0o600 });
    try {
      const code = await main(['--key', tmp, '--timestamp', '2027-01-01T09:30:00Z'], {});
      assert.equal(code, 0);
      const printed = JSON.parse(logs[logs.length - 1]);
      assert.deepEqual(Object.keys(printed), ['domain', 'timestamp', 'signed_timestamp']);
      assert.equal(printed.timestamp, '2027-01-01T09:30:00Z');
      assert.equal(printed.domain, REGISTRY_DOMAIN);
      assert.equal(errs.some((l) => l.startsWith(`pubkey: ${RAW_PUB_B64}`)), true, 'stderr names the matching raw public key');
      assert.equal(errs[errs.length - 1].includes('POST to https://registry.modelcontextprotocol.io/v0.1/auth/http'), true);
    } finally { fs.unlinkSync(tmp); }
    assert.equal(await main(['--help']), 0);
    assert.equal(logs.some((l) => l.includes('registry-publish — sign a timestamp')), true);
    assert.equal(await main(['--bogus']), 1);
  } finally { console.log = oldLog; console.error = oldErr; if (oldKey === undefined) delete process.env.MCP_REGISTRY_KEY_PEM; else process.env.MCP_REGISTRY_KEY_PEM = oldKey; }
});

await test('wiring: the helper is a plain documented script and npm test runs this file', async () => {
  const src = fs.readFileSync(path.join(root, 'scripts', 'registry-publish.mjs'), 'utf8');
  assert.ok(src.includes('v=MCPv1; k=ed25519; p='), 'documents the marker format');
  assert.ok(src.includes('--publish'), 'documents the --publish mode');
  assert.ok(src.includes('MCP_REGISTRY_KEY_PEM'), 'documents the key env var');
  assert.ok(PKG.scripts.test.includes('test/registry-publish.test.mjs'), 'npm test runs test/registry-publish.test.mjs');
  assert.equal(PKG.scripts['registry:publish'], 'node scripts/registry-publish.mjs');
});

// ── scripts/registry-rotate.mjs: rotate the key in one process, private half in memory only ──
const ROTATE = await import('../scripts/registry-rotate.mjs');

await test('rotate pubkeyConstantLine: 44-char base64 raw key in 12-char chunks, 32 raw bytes, rejects other sizes', async () => {
  const line = ROTATE.pubkeyConstantLine(RAW_PUB_B64);
  assert.equal(line, `export const MCP_REGISTRY_HTTP_PUBKEY = ['${RAW_PUB_B64.slice(0, 12)}', '${RAW_PUB_B64.slice(12, 24)}', '${RAW_PUB_B64.slice(24, 36)}', '${RAW_PUB_B64.slice(36)}'].join('');`);
  assert.ok(ROTATE.PUBKEY_CONSTANT_RE.test(line), 'the replacement is itself the constant line shape');
  assert.throws(() => ROTATE.pubkeyConstantLine('AAAA'), /32 raw bytes/);
});

await test('rotateKeyPair: new key, patched source, marker pubkey = new key, signature verifies against it', async () => {
  const fake = `// header\n${MCP_REGISTRY_HTTP_PUBKEY_LINE}\nexport const MCP_REGISTRY_AUTH_MARKER = \`v=MCPv1; k=ed25519; p=\${MCP_REGISTRY_HTTP_PUBKEY}\\n\`;\n`;
  const r = ROTATE.rotateKeyPair({ source: fake, now: () => new Date('2027-01-01T09:30:00.789Z') });
  assert.equal(r.pubkey.length, 44);
  assert.equal(Buffer.from(r.pubkey, 'base64').length, 32);
  assert.notEqual(r.pubkey, MCP_REGISTRY_HTTP_PUBKEY, 'a fresh key replaces the constant');
  assert.equal(r.timestamp, '2027-01-01T09:30:00Z');
  assert.deepEqual(Object.keys(r.payload), ['domain', 'timestamp', 'signed_timestamp']);
  assert.equal(r.payload.timestamp, r.timestamp);
  assert.equal(r.payload.domain, REGISTRY_DOMAIN);
  assert.match(r.payload.signed_timestamp, /^[0-9a-f]{128}$/);
  assert.equal(r.patchedSource, fake.replace(MCP_REGISTRY_HTTP_PUBKEY_LINE, r.line));
  assert.ok(r.patchedSource.includes(`p=\${MCP_REGISTRY_HTTP_PUBKEY}`), 'the rest of the module is untouched');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(r.pubkey, 'base64')]);
  assert.equal(crypto.verify(null, Buffer.from(r.timestamp, 'utf8'),
    crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), Buffer.from(r.payload.signed_timestamp, 'hex')), true);
});

await test('rotateKeyPair: requires exactly one constant line in the source; the real worker/mcp.js has one', async () => {
  assert.throws(() => ROTATE.rotateKeyPair({ source: 'export const X = 1;\n' }), /found 0/);
  assert.throws(() => ROTATE.rotateKeyPair({ source: `${MCP_REGISTRY_HTTP_PUBKEY_LINE}\n${MCP_REGISTRY_HTTP_PUBKEY_LINE}\n` }), /found 2/);
  const real = fs.readFileSync(path.join(root, 'worker', 'mcp.js'), 'utf8');
  const hits = real.match(new RegExp(ROTATE.PUBKEY_CONSTANT_RE.source, 'g')) ?? [];
  assert.equal(hits.length, 1, 'worker/mcp.js has exactly one MCP_REGISTRY_HTTP_PUBKEY line');
  // patching a copy of the real file in memory keeps every export and yields a new valid key
  const patched = ROTATE.rotateKeyPair({ source: real, timestamp: '2027-01-01T09:30:00Z' });
  assert.ok(patched.patchedSource.includes('export const MCP_REGISTRY_AUTH_MARKER'));
  assert.equal((patched.patchedSource.match(new RegExp(ROTATE.PUBKEY_CONSTANT_RE.source, 'g')) ?? []).length, 1);
  assert.notEqual(patched.pubkey, MCP_REGISTRY_HTTP_PUBKEY);
});

await test('rotate main: patches the target file and prints the auth payload; --dry-run writes nothing; errors exit 1', async () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'rot-'));
  const file = path.join(tmpDir, 'mcp.js');
  const original = `${MCP_REGISTRY_HTTP_PUBKEY_LINE}\nother line\n`;
  fs.writeFileSync(file, original);
  const out = []; const err = [];
  const deps = { now: () => new Date('2027-01-01T09:30:00Z'), stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
  try {
    // dry run leaves the file alone
    assert.equal(await ROTATE.main(['--file', file, '--dry-run'], deps), 0);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.ok(err.some((l) => l.includes('dry run')));
    // real run patches it and prints only the payload on stdout
    assert.equal(await ROTATE.main(['--file', file], deps), 0);
    const written = fs.readFileSync(file, 'utf8');
    assert.ok(!written.includes(MCP_REGISTRY_HTTP_PUBKEY), 'old pubkey replaced');
    assert.ok(written.includes('other line'), 'rest of the file untouched');
    const payload = JSON.parse(out[out.length - 1]);
    assert.deepEqual(Object.keys(payload), ['domain', 'timestamp', 'signed_timestamp']);
    assert.equal(payload.timestamp, '2027-01-01T09:30:00Z');
    assert.match(payload.signed_timestamp, /^[0-9a-f]{128}$/);
    const pubLine = [...err].reverse().find((l) => l.startsWith('pubkey: '));
    assert.ok(pubLine, 'stderr names the new pubkey');
    const newPub = pubLine.slice('pubkey: '.length).split(' ')[0];
    assert.equal(Buffer.from(newPub, 'base64').length, 32);
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(newPub, 'base64')]);
    assert.equal(crypto.verify(null, Buffer.from(payload.timestamp, 'utf8'),
      crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' }), Buffer.from(payload.signed_timestamp, 'hex')), true);
    assert.ok(written.includes(newPub.slice(0, 12)), 'the file now holds the new pubkey');
    assert.ok(!JSON.stringify(payload).includes('PRIVATE'), 'nothing key-ish in the printed payload');
    // help, bad flag, missing file
    assert.equal(await ROTATE.main(['--help'], deps), 0);
    assert.equal(await ROTATE.main(['--bogus'], deps), 1);
    assert.equal(await ROTATE.main(['--file', path.join(tmpDir, 'nope.js')], deps), 1);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

await test('wiring: registry scripts stay out of any key material; npm exposes the publish helper', async () => {
  for (const f of ['scripts/registry-publish.mjs', 'scripts/registry-rotate.mjs', 'registry/README.md']) {
    const s = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/BEGIN (RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY/.test(s), `${f} contains no PEM private key block`);
    assert.ok(!/[A-Za-z0-9+/]{60,}={0,2}/.test(s.replace(/[0-9a-f]{60,}/g, '')), `${f} contains no long base64 blob`);
  }
  assert.equal(PKG.scripts['registry:publish'], 'node scripts/registry-publish.mjs');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
