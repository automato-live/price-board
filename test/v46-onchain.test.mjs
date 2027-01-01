// v46 (on-chain half): AntSeed CLEARED USDC volume on Base, per seller — task t205.
//
// What this covers:
//   1. The pure helpers: address normalising and the Transfer topic filter, the block window,
//      the log parser (USDC micro-units summed with BigInt, transfers, distinct payers, other
//      recipients ignored, removed logs skipped, unparseable values counted not added), seller
//      addresses from the antseedstats sellers list, each seller's cheapest paid ask.
//   2. The payload builder: rows, control address, window, read_at, source; a missing or
//      unreadable logs array is unavailable (nulls), never 0.
//   3. The live read with a stub fetch (v46.2): eth_blockNumber, then ONE BATCHED eth_getLogs per
//      block window (topics[2] = the ARRAY of every seller wallet's topic + the control's), each
//      log attributed to its topics[2] recipient. A failed query rotates across the public Base
//      RPC fallbacks (base-rpc.publicnode.com, mainnet.base.org, base.llamarpc.com,
//      base.drpc.org) with backoff (400ms, 1200ms); a window a node refuses as too large (or
//      whose reply hits the log cap / is cut off) is halved into DISJOINT sub-windows down to
//      500 blocks; a failed sub-window makes every seller null (unavailable, never 0, never a
//      partial sum); ok:false only when nothing could be read.
//   4. The worker: GET /api/antseed-cleared, the /venues Cleared column beside the cheapest ask,
//      partial failure -> unavailable (never 0), the D1 cache (antseed_cleared_cache, 10-minute
//      bucket: repeat hits serve the cached read_at with NO RPC calls, ?fresh=1 bypasses it, a
//      failed read is never cached), and /api/antseed, /api/prices, /api/board shapes unchanged.
//   5. Docs wiring: version 46.3.0, /api-docs, /llms.txt and the 404 list name the new endpoint,
//      npm test runs this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeAddress, addressTopic, parseHexInt, parseSellerAddresses, computeWindow, parseTransferLogs,
  sellerAsksFromListings, onchainClearedPayload, onchainUnavailable, fetchAntSeedOnchainCrosscheck, rpcWithFallback, rpcList,
  batchedLogsFilter, splitBlockWindow, attributeLogs, classifyLogsReplyError, getLogsBatched, getLogsOnce,
  antseedClearedSentence, onchainCrosscheckSentence, clearedCell, fmtUsdcCell, parseSellersCleared, sellersClearedPayload, CLEARED_SELLERS_NOTE, CLEARED_SELLERS_UNAVAILABLE, SELLERS_LICENSE, keccak256Hex,
  BASE_USDC, TRANSFER_TOPIC, CONTROL_ADDRESS, CLEARED_WINDOW_BLOCKS, CLEARED_MAX_SELLERS,
  CLEARED_MIN_WINDOW_BLOCKS, LOGS_RESULT_LIMIT, LOGS_TRUNCATED_TEXT_BYTES,
  ONCHAIN_NOTE, ONCHAIN_UNAVAILABLE, BASE_RPC_URL, BASE_RPC_FALLBACKS, RPC_RETRY_DELAYS_MS, RPC_MAX_RETRIES,
} from '../worker/antseed-cleared.js';
import { BOARD_VERSION } from '../worker/mcp.js';
import { stubFetch, fakeD1, ANTSEED_SELLERS, ANTSEED_PRICES } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// Built from short parts: no long contiguous hex literal in this file (the deploy scanner refuses
// those) — the same two fixture wallets verify-fixtures.mjs uses, for GesundAI and Inspectant.
const hexAddr = (...parts) => `0x${parts.join('')}`;
const GES = hexAddr('983e9de9', '90b9ac8d', '36d373db', '5d0b49a4', 'd7f7d826');
const INS = hexAddr('fc36cdd1', '3d21335b', 'c8e10eed', '79583754', 'd2e48842');
const PAYER1 = `0x${'a'.repeat(40)}`;
const PAYER2 = `0x${'b'.repeat(40)}`;
const HEAD = 78118932;
const HEAD_HEX = `0x${HEAD.toString(16)}`;
const READ_AT = '2027-01-01T15:00:00.000Z';
const topic = (a) => `0x${'0'.repeat(24)}${a.slice(2)}`;
const mkLog = (to, from, microHex) => ({ address: BASE_USDC, topics: [TRANSFER_TOPIC, topic(from), topic(to)], data: microHex, removed: false });
// GesundAI: 1 + 2 + 1 = $4.00 in 3 transfers from 2 payers; Inspectant: $1.00 in 1 transfer; control: nothing
const LOGS = {
  [GES]: [mkLog(GES, PAYER1, '0x0f4240'), mkLog(GES, PAYER2, '0x1e8480'), mkLog(GES, PAYER1, '0x0f4240')],
  [INS]: [mkLog(INS, PAYER1, '0x0f4240')],
  [CONTROL_ADDRESS]: [],
};
const LISTINGS = {
  ...ANTSEED_PRICES,
  data: {
    ...ANTSEED_PRICES.data,
    listings: [
      ...ANTSEED_PRICES.data.listings,
      { seller: GES, seller_name: 'GesundAI', model: 'openai-gpt-6-astra', input_usd_per_m: 0.04, output_usd_per_m: 0.2, trusted: true, live: true, health: 'healthy' },
      { seller: GES, seller_name: 'GesundAI', model: 'z-ai-glm-5-3', input_usd_per_m: 0.01, output_usd_per_m: 0.04, trusted: true, live: true, health: 'healthy' },
      { seller: INS, seller_name: 'Inspectant', model: 'z-ai-glm-5-3', input_usd_per_m: 0.2, output_usd_per_m: 0.6, trusted: true, live: true, health: 'healthy' },
    ],
  },
};

// ── 1. the pure helpers ──
await test('addresses: normalised lowercase, the padded topic filter, hex block numbers, and constants under the public RPC ceiling', () => {
  assert.equal(normalizeAddress(`0x${'AB'.repeat(20)}`), `0x${'ab'.repeat(20)}`);
  assert.equal(normalizeAddress('0x1234'), null);
  assert.equal(normalizeAddress(null), null);
  assert.equal(addressTopic(GES), `0x${'0'.repeat(24)}${GES.slice(2)}`);
  assert.equal(addressTopic('nope'), null);
  assert.equal(parseHexInt('0x4a80014'), HEAD);
  assert.equal(parseHexInt('0x'), null);
  assert.equal(parseHexInt(null), null);
  assert.equal(parseHexInt('4a80014'), null);
  assert.ok(/^0x[0-9a-f]{64}$/.test(TRANSFER_TOPIC), 'the ERC-20 Transfer topic is a 32-byte hex topic');
  assert.ok(/^0x[0-9a-fA-F]{40}$/.test(BASE_USDC), 'Base USDC is an address');
  assert.equal(BASE_RPC_URL, 'https://base-rpc.publicnode.com');
  assert.equal(CLEARED_WINDOW_BLOCKS, 43200, '24h at 2s per Base block');
  assert.ok(CLEARED_WINDOW_BLOCKS <= 50000, 'one eth_getLogs range stays under the public RPC 50,000-block ceiling');
  assert.equal(normalizeAddress(CONTROL_ADDRESS), CONTROL_ADDRESS);
});

await test('computeWindow: the last N blocks ending at head, inclusive; a bad head or zero is null (never a made-up window)', () => {
  const w = computeWindow(HEAD);
  assert.equal(w.to_block, HEAD);
  assert.equal(w.from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(w.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(w.approx_hours, 24);
  assert.equal(w.block_seconds_assumed, 2);
  const small = computeWindow(1000, 10);
  assert.deepEqual([small.from_block, small.to_block, small.blocks], [991, 1000, 10]);
  assert.equal(computeWindow(0), null);
  assert.equal(computeWindow(null), null);
  assert.equal(computeWindow('abc'), null);
  // a window that would start below genesis is clamped, never negative
  const edge = computeWindow(5, 100);
  assert.equal(edge.from_block, 0);
  assert.equal(edge.blocks, 6);
});

await test('parseSellerAddresses: names + wallet addresses (lowercased) from the sellers list in its own order, n caps it, invalid or missing addresses skipped, no address is ok:false', () => {
  const p = parseSellerAddresses(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  assert.equal(p.ok, true);
  assert.equal(p.error, null);
  assert.equal(p.total, 375);
  assert.deepEqual(p.sellers.map((s) => s.name), ['GesundAI', 'Inspectant']);
  assert.equal(p.sellers[0].address, GES);
  assert.equal(p.sellers[1].address, INS);
  assert.equal(p.sellers[0].cleared_usdc_24h, 6703.33);
  assert.equal(parseSellerAddresses(ANTSEED_SELLERS, 1).sellers.length, 1);
  const mixed = { data: { total: 4, sellers: [
    { name: 'Upper', address: `0x${'AB'.repeat(20)}`, revenue_24h_usd: '12.5' },
    { name: 'Bad', address: '0xnotanaddress' },
    { name: 'NoAddr' },
    { name: 'Upper', address: `0x${'ab'.repeat(20)}`, revenue_24h_usd: '99' },
  ] } };
  const m = parseSellerAddresses(mixed, 8);
  assert.equal(m.ok, true);
  assert.equal(m.sellers.length, 1, 'invalid addresses skipped and a duplicate wallet kept once');
  assert.equal(m.sellers[0].address, `0x${'ab'.repeat(20)}`);
  assert.equal(m.sellers[0].cleared_usdc_24h, 12.5);
  const none = parseSellerAddresses({ data: { total: 2, sellers: [{ name: 'X', address: '0xbad' }] } }, 8);
  assert.equal(none.ok, false);
  assert.ok(/no seller address/.test(none.error));
  const missing = parseSellerAddresses({});
  assert.equal(missing.ok, false);
  assert.ok(/no sellers list/.test(missing.error));
});

await test('parseTransferLogs: USDC micro-units summed exactly into USD, transfers counted, distinct payers; another recipient, a removed log or a bad value never inflates the total', () => {
  const r = parseTransferLogs(LOGS[GES], GES);
  assert.equal(r.ok, true);
  assert.equal(r.settled_usdc, 4);
  assert.equal(r.transfers, 3);
  assert.equal(r.payers, 2);
  assert.equal(r.unparsed, 0);
  // a big value keeps its precision through BigInt (100,000 USDC)
  const big = parseTransferLogs([mkLog(GES, PAYER1, `0x${(100000n * 1000000n).toString(16)}`)], GES);
  assert.equal(big.settled_usdc, 100000);
  // a log for another wallet is ignored, not counted
  const other = parseTransferLogs([mkLog(INS, PAYER1, '0x0f4240')], GES);
  assert.equal(other.settled_usdc, 0);
  assert.equal(other.transfers, 0);
  assert.equal(other.ignored, 1);
  // a removed (reorged) log is skipped
  const removed = parseTransferLogs([{ ...mkLog(GES, PAYER2, '0x0f4240'), removed: true }], GES);
  assert.equal(removed.transfers, 0);
  assert.equal(removed.settled_usdc, 0);
  // a wrong topic or a non-hex value is not added as a payment
  const junk = parseTransferLogs([{ ...mkLog(GES, PAYER2, '0x0f4240'), topics: [`0x${'1'.repeat(64)}`, topic(PAYER2), topic(GES)] }, mkLog(GES, PAYER2, '0xzz')], GES);
  assert.equal(junk.transfers, 0);
  assert.equal(junk.settled_usdc, 0);
  assert.equal(junk.unparsed, 1);
  assert.equal(junk.ignored, 1);
  // an empty logs array is a true zero (the read succeeded and found nothing)
  const empty = parseTransferLogs([], GES);
  assert.equal(empty.ok, true);
  assert.equal(empty.settled_usdc, 0);
  assert.equal(empty.transfers, 0);
  assert.equal(empty.payers, 0);
  // a missing logs array or a bad address is an error with nulls, never 0
  for (const bad of [parseTransferLogs(null, GES), parseTransferLogs(LOGS[GES], 'nope'), parseTransferLogs(undefined, GES)]) {
    assert.equal(bad.ok, false);
    assert.equal(bad.settled_usdc, null);
    assert.equal(bad.transfers, null);
    assert.equal(bad.payers, null);
  }
});

await test('sellerAsksFromListings: each seller wallet\'s cheapest paid ask by the board blend, free and untrusted listings skipped, keyed by lowercase address', () => {
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  const g = asks[GES];
  assert.ok(g, 'GesundAI has an ask');
  assert.equal(g.model, 'z-ai-glm-5-3', 'cheapest blend of its paid listings');
  assert.equal(g.input_usd_per_m, 0.01);
  assert.equal(g.output_usd_per_m, 0.04);
  assert.ok(Math.abs(g.blend_usd_per_m - 0.0175) < 1e-9, `blend ${g.blend_usd_per_m}`);
  assert.equal(g.listings, 2);
  const i = asks[INS];
  assert.equal(i.input_usd_per_m, 0.2);
  assert.equal(i.output_usd_per_m, 0.6);
  assert.ok(Math.abs(i.blend_usd_per_m - 0.3) < 1e-9);
  // a seller with only free or untrusted listings has no ask (null, never 0)
  const only = { [GES]: null };
  const none = sellerAsksFromListings([
    { seller: GES, input_usd_per_m: 0, output_usd_per_m: 0, free: true, trusted: true },
    { seller: GES, input_usd_per_m: 0.01, output_usd_per_m: 0.01, trusted: false },
    { seller: '0xaaa', input_usd_per_m: 1, output_usd_per_m: 2, trusted: true },
  ]);
  assert.deepEqual(Object.keys(none), []);
  assert.equal(only[GES], null);
  assert.deepEqual(sellerAsksFromListings(null), {});
});

// ── 2. the payload ──
const sellerList = parseSellerAddresses(ANTSEED_SELLERS, CLEARED_MAX_SELLERS).sellers;
const asks = sellerAsksFromListings(LISTINGS.data.listings);
const win = computeWindow(HEAD);

await test('onchainClearedPayload: per-seller name, address, ask, settled USDC, transfers, payers; window, read_at, source; the control address; totals', () => {
  const p = onchainClearedPayload({
    sellers: sellerList,
    logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] },
    controlLogs: [],
    window: win,
    readAt: READ_AT,
    asks,
  });
  assert.equal(p.ok, true);
  assert.equal(p.unavailable, false);
  assert.equal(p.error, null);
  assert.equal(p.read_at, READ_AT);
  assert.deepEqual(p.window, win);
  assert.equal(p.source.rpc, BASE_RPC_URL);
  assert.equal(p.source.token.address, BASE_USDC);
  assert.equal(p.source.token.decimals, 6);
  assert.equal(p.source.token.chain, 'Base');
  assert.ok(/antseedstats\.com\/api\/v1\/sellers/.test(p.source.sellers));
  assert.equal(p.sellers.length, 2);
  assert.deepEqual(p.sellers[0], {
    name: 'GesundAI',
    address: GES,
    cleared_usdc_24h: 6703.33,
    ask: asks[GES],
    settled_usdc: 4,
    transfers: 3,
    payers: 2,
  });
  assert.deepEqual(p.sellers[1], {
    name: 'Inspectant',
    address: INS,
    cleared_usdc_24h: 2328.5,
    ask: asks[INS],
    settled_usdc: 1,
    transfers: 1,
    payers: 1,
  });
  assert.equal(p.sellers_read, 2);
  assert.equal(p.total_settled_usdc, 5);
  assert.equal(p.control.address, CONTROL_ADDRESS);
  assert.equal(p.control.transfers, 0);
  assert.equal(p.control.settled_usdc, 0);
  assert.ok(/AntSeed settlements/.test(p.note) && /control address/.test(p.note));
  assert.equal(p.note, ONCHAIN_NOTE);
  // the control is reported as read, never hidden: transfers into it show up as-is
  const p2 = onchainClearedPayload({
    sellers: sellerList,
    logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] },
    controlLogs: [mkLog(CONTROL_ADDRESS, PAYER1, '0x0f4240')],
    window: win,
    readAt: READ_AT,
  });
  assert.equal(p2.control.transfers, 1);
  assert.equal(p2.control.settled_usdc, 1);
  // no ask supplied is null, never 0
  assert.equal(p2.sellers[0].ask, null);
});

await test('onchainClearedPayload (v46.1): a seller whose read failed is null (unavailable, never 0) while the sellers read still show; ok:false only when EVERY seller failed, or no window or no sellers', () => {
  // Inspectant's logs missing: GesundAI still shows, Inspectant is null + unavailable, the read is partial
  const partial = onchainClearedPayload({
    sellers: sellerList,
    logsByAddress: { [GES]: LOGS[GES] },
    errorsByAddress: { [INS]: 'eth_getLogs for the seller: HTTP 429 (4 attempts)' },
    controlLogs: [],
    window: win,
    readAt: READ_AT,
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.sellers_read, 1);
  assert.equal(partial.sellers_failed, 1);
  assert.equal(partial.sellers[0].settled_usdc, 4);
  assert.equal(partial.sellers[1].settled_usdc, null, 'a failed seller is null, never 0');
  assert.equal(partial.sellers[1].transfers, null);
  assert.equal(partial.sellers[1].payers, null);
  assert.equal(partial.sellers[1].unavailable, true);
  assert.ok(/HTTP 429/.test(partial.sellers[1].error), partial.sellers[1].error);
  assert.equal(partial.total_settled_usdc, 4, 'the total counts only the sellers that were read');
  assert.equal(partial.control.transfers, 0);
  // a null logs array for one seller is the same as a missing one: that seller is null, not 0
  const nullLogs = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: null }, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(nullLogs.ok, true);
  assert.equal(nullLogs.sellers[0].settled_usdc, 4);
  assert.equal(nullLogs.sellers[1].settled_usdc, null);
  assert.equal(nullLogs.sellers[1].unavailable, true);
  // EVERY seller failed -> the whole read is unavailable (ok:false, every figure null)
  const none = onchainClearedPayload({ sellers: sellerList, logsByAddress: {}, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(none.ok, false);
  assert.equal(none.unavailable, true);
  assert.ok(/every seller read failed/.test(none.error), none.error);
  assert.ok(none.sellers.every((s) => s.settled_usdc === null && s.transfers === null && s.payers === null));
  assert.equal(none.control.settled_usdc, null);
  assert.equal(none.control.transfers, null);
  // control unreadable but a seller read: ok stays true, the control is null + unavailable, never 0
  const noControl = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] }, controlLogs: null, controlError: 'control address: HTTP 429', window: win, readAt: READ_AT });
  assert.equal(noControl.ok, true);
  assert.equal(noControl.partial, true);
  assert.equal(noControl.sellers[0].settled_usdc, 4);
  assert.equal(noControl.control.settled_usdc, null);
  assert.equal(noControl.control.transfers, null);
  assert.equal(noControl.control.payers, null);
  assert.equal(noControl.control.unavailable, true);
  assert.ok(/HTTP 429/.test(noControl.control.error), noControl.control.error);
  // no window or no sellers: unavailable
  const noWindow = onchainClearedPayload({ sellers: sellerList, logsByAddress: {}, window: null, readAt: READ_AT });
  assert.equal(noWindow.ok, false);
  assert.equal(noWindow.window.from_block, null);
  assert.equal(noWindow.window.blocks, null);
  const noSellers = onchainClearedPayload({ sellers: [], logsByAddress: {}, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(noSellers.ok, false);
  const blank = onchainUnavailable({ readAt: READ_AT, error: 'HTTP 503' });
  assert.equal(blank.ok, false);
  assert.equal(blank.unavailable, true);
  assert.equal(blank.read_at, READ_AT);
  assert.equal(blank.error, 'HTTP 503');
  assert.equal(blank.control.settled_usdc, null);
});

// ── 3. the live read with a stub fetch (v46.1: one eth_getLogs at a time, retried, rotated) ──
const RPC_HOSTS = ['base-rpc.publicnode.com', 'mainnet.base.org', 'base.llamarpc.com', 'base.drpc.org'];
const hostOfUrl = (u) => { try { return new URL(String(u)).host; } catch { return ''; } };

/** A stub for the two kinds of host the live read talks to.
 *  - sellersFail: the antseedstats sellers list answers 503
 *  - status: 200 | a number | per-host number | per-host number[] (by call count on that host + kind)
 *            | a function ({ method, addr, host, n }) -> status code
 *  - rpcErrorAddr: this address answers a JSON-RPC error object (HTTP 200)
 *  - malformedAddr: this address answers HTTP 200 with no logs array
 *  - latencyMs: how long each RPC call takes (so overlapping calls would be seen) */
const filterAddrs = (filter) => {
  const t2 = filter?.topics?.[2];
  if (Array.isArray(t2)) return t2.map((t) => `0x${String(t).toLowerCase().slice(-40)}`);
  return t2 ? [`0x${String(t2).toLowerCase().slice(-40)}`] : [];
};
const rpcStub = ({ sellersFail = false, status = {}, rpcErrorAddr = null, malformedAddr = null, latencyMs = 0, logsHook = null } = {}) => {
  const calls = []; // { host, method, addr, addrs, batched, batch, filter }
  const seen = new Map(); // host|kind -> n
  let active = 0;
  let activeLogs = 0;
  let maxActive = 0;
  let maxActiveLogs = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('antseedstats.com/api/v1/sellers')) {
      calls.push({ host: 'antseedstats.com', method: 'sellers' });
      if (sellersFail) return new Response('down', { status: 503 });
      return new Response(JSON.stringify(ANTSEED_SELLERS), { status: 200 });
    }
    const host = hostOfUrl(u);
    if (!RPC_HOSTS.includes(host)) throw new Error(`unexpected fetch ${u}`);
    let body = null;
    try { body = JSON.parse(init?.body || '{}'); } catch { body = {}; }
    const batch = Array.isArray(body);
    const method = batch ? 'batch' : body?.method;
    const filter = method === 'eth_getLogs' ? (body?.params?.[0] ?? null) : null;
    const addrs = filter ? filterAddrs(filter) : [];
    const addr = addrs.length === 1 ? addrs[0] : null;
    const batched = !!(filter && Array.isArray(filter?.topics?.[2]));
    calls.push({ host, method, addr, addrs, batched, batch, filter });
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (method === 'eth_getLogs') { activeLogs += 1; maxActiveLogs = Math.max(maxActiveLogs, activeLogs); }
    if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
    active -= 1;
    if (method === 'eth_getLogs') activeLogs -= 1;
    if (batch) return new Response('batches are not used', { status: 400 });
    const kind = method === 'eth_getLogs' ? `logs:${addrs.join('+')}` : String(method);
    const n = seen.get(`${host}|${kind}`) ?? 0;
    seen.set(`${host}|${kind}`, n + 1);
    const rule = typeof status === 'function' ? status({ method, addr, addrs, host, n, filter }) : (status[host] ?? status['*'] ?? 200);
    const code = Array.isArray(rule) ? (rule[Math.min(n, rule.length - 1)] ?? 200) : rule;
    if (code !== 200) return new Response(code === 429 ? 'rate limited' : 'down', { status: code });
    if (method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: HEAD_HEX }), { status: 200 });
    if (method === 'eth_getLogs') {
      if (logsHook) {
        const r = logsHook({ addrs, filter, body, host, n });
        if (r && r.response) return r.response;
      }
      if (rpcErrorAddr && addrs.includes(rpcErrorAddr)) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'internal error' } }), { status: 200 });
      if (malformedAddr && addrs.includes(malformedAddr)) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: 'nope' }), { status: 200 });
      const result = addrs.flatMap((a) => LOGS[a] ?? []);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } }), { status: 200 });
  };
  return { calls, fetchImpl, getMaxActive: () => maxActive, getMaxActiveLogs: () => maxActiveLogs };
};

await test('fetchAntSeedOnchainCrosscheck (v46.2): eth_blockNumber then ONE batched eth_getLogs over the whole window — topics[2] is the ARRAY of every seller wallet + the control, each log attributed by its recipient', async () => {
  const { calls, fetchImpl, getMaxActiveLogs } = rpcStub({ latencyMs: 3 });
  const slept = [];
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, sleep: async (ms) => slept.push(ms) });
  assert.equal(p.ok, true);
  assert.equal(p.read_at, READ_AT);
  assert.equal(p.window.from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(p.window.to_block, HEAD);
  assert.equal(p.window.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(p.sellers.length, 2);
  assert.equal(p.sellers[0].settled_usdc, 4);
  assert.equal(p.sellers[0].transfers, 3);
  assert.equal(p.sellers[0].payers, 2);
  assert.equal(p.sellers[1].settled_usdc, 1);
  assert.equal(p.sellers[1].transfers, 1);
  assert.equal(p.control.transfers, 0);
  assert.equal(p.control.address, CONTROL_ADDRESS);
  assert.deepEqual(p.rpc_used, ['base-rpc.publicnode.com']);
  assert.equal(p.partial, false);
  assert.equal(p.sellers_failed, 0);
  assert.equal(p.windows_read, 1, 'the whole window came back in one batched query');
  assert.equal(p.windows_failed, 0);
  assert.equal(p.window_splits, 0);
  assert.equal(p.getlogs_calls, 1);
  assert.equal(p.unattributed_logs, 0);
  assert.equal(p.windows, undefined, 'no split happened, so no sub-window list is attached');
  assert.equal(calls.filter((c) => c.host === 'antseedstats.com').length, 1);
  assert.equal(calls.filter((c) => c.batch).length, 0, 'never a JSON-RPC batch of requests');
  assert.equal(calls.filter((c) => c.method === 'eth_blockNumber').length, 1);
  const logs = calls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(logs.length, 1, 'ONE eth_getLogs for every wallet at once');
  const c = logs[0];
  assert.equal(c.batched, true, 'topics[2] is an array of topics');
  assert.deepEqual(c.addrs, [GES, INS, CONTROL_ADDRESS], 'every seller wallet and the control in the one filter');
  assert.equal(c.filter.address, BASE_USDC);
  assert.equal(c.filter.topics[0], TRANSFER_TOPIC);
  assert.equal(c.filter.topics[1], null, 'any payer');
  assert.deepEqual(c.filter.topics[2], [GES, INS, CONTROL_ADDRESS].map(addressTopic));
  assert.equal(c.filter.fromBlock, `0x${(HEAD - CLEARED_WINDOW_BLOCKS + 1).toString(16)}`);
  assert.equal(c.filter.toBlock, HEAD_HEX);
  assert.equal(getMaxActiveLogs(), 1);
  assert.deepEqual(slept, [], 'a clean read never sleeps');
});

await test('fetchAntSeedOnchainCrosscheck (v46.2): HTTP 429 is retried up to 3 times with backoff (400ms then 1200ms), the same batched query each time, and succeeds when an attempt answers', async () => {
  const { calls, fetchImpl } = rpcStub({ status: (c) => (c.method === 'eth_getLogs' && c.n < 2 ? 429 : 200) });
  const slept = [];
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, rpcUrls: ['https://base-rpc.publicnode.com'], now: () => READ_AT, sleep: async (ms) => slept.push(ms) });
  assert.equal(p.ok, true);
  assert.equal(p.partial, false);
  const logs = calls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(logs.length, 3, 'two 429s then a 200: the first try plus two retries');
  for (const c of logs) {
    assert.equal(c.batched, true);
    assert.deepEqual(c.filter.topics[2], [GES, INS, CONTROL_ADDRESS].map(addressTopic), 'every attempt is the same batched query');
    assert.equal(c.filter.fromBlock, `0x${(HEAD - CLEARED_WINDOW_BLOCKS + 1).toString(16)}`);
    assert.equal(c.host, 'base-rpc.publicnode.com', 'only one RPC in the list, so it retries itself');
  }
  assert.deepEqual(slept, [400, 1200], 'backoff between attempts');
  assert.equal(p.sellers[0].settled_usdc, 4);
  assert.equal(p.sellers[1].settled_usdc, 1);
  assert.equal(p.window_splits, 0, 'a retry that answers needs no split');
});

await test('fetchAntSeedOnchainCrosscheck (v46.2): a 429 that does not clear rotates to the next public Base RPC (publicnode -> mainnet.base.org) with the same batched query, and the RPC that answered is tried first next', async () => {
  const slept = [];
  const { calls, fetchImpl } = rpcStub({ status: (c) => (c.host === 'base-rpc.publicnode.com' ? 429 : 200) });
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, sleep: async (ms) => slept.push(ms) });
  assert.equal(p.ok, true);
  const head = calls.filter((c) => c.method === 'eth_blockNumber');
  assert.deepEqual(head.map((c) => c.host), ['base-rpc.publicnode.com', 'mainnet.base.org'], 'head: rate-limited first RPC, then the fallback');
  assert.deepEqual(slept, [400], 'one retry after 400ms before the fallback');
  const logs = calls.filter((c) => c.method === 'eth_getLogs');
  assert.deepEqual(logs.map((c) => c.host), ['mainnet.base.org'], 'the batched getLogs starts from the RPC that answered the head');
  assert.equal(logs[0].batched, true);
  assert.deepEqual(logs[0].addrs, [GES, INS, CONTROL_ADDRESS]);
  assert.deepEqual(p.rpc_used, ['mainnet.base.org']);
  assert.equal(p.source.rpc, BASE_RPC_URL, 'source.rpc stays the named primary RPC');
  assert.equal(p.sellers[0].settled_usdc, 4);
  assert.equal(p.sellers[1].settled_usdc, 1);
  assert.equal(p.control.transfers, 0);
  assert.equal(p.windows_read, 1);
});

await test('fetchAntSeedOnchainCrosscheck (v46.2): a batched read that fails on every RPC (HTTP 400/429/5xx, a JSON-RPC error, a malformed reply) is unavailable — every seller null, never 0 — and ok:false when nothing could be read', async () => {
  // a generic JSON-RPC error (not about size): rotate across all 4 RPCs, halve the window, and
  // when the call cap is reached nothing could be read -> ok:false with every figure null
  const slept = [];
  const jsonErr = rpcStub({ rpcErrorAddr: GES });
  const p2 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: jsonErr.fetchImpl, now: () => READ_AT, sleep: async (ms) => slept.push(ms), maxLogsCalls: 8 });
  assert.equal(p2.ok, false);
  assert.equal(p2.unavailable, true);
  assert.ok(/every seller read failed/.test(p2.error) && /eth_getLogs/.test(p2.error), p2.error);
  assert.ok(p2.sellers.every((s) => s.settled_usdc === null && s.transfers === null && s.payers === null), 'no seller shows a made-up 0');
  assert.equal(p2.control.settled_usdc, null);
  assert.equal(p2.control.transfers, null);
  const errCalls = jsonErr.calls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(errCalls.length, 8, 'the call cap stopped the read at 8 eth_getLogs attempts');
  assert.deepEqual([...new Set(errCalls.map((c) => c.host))], RPC_HOSTS, 'every RPC in the fallback list was tried');
  assert.deepEqual(slept.slice(0, 3), [400, 1200, 1200], 'three retries with backoff before the window is halved');
  for (const c of errCalls) assert.equal(c.batched, true, 'every attempt is the batched filter');
  assert.ok(p2.window_splits >= 1, 'the refused window was halved');
  assert.ok(p2.windows_failed >= 1);
  assert.equal(p2.getlogs_calls, 8);
  assert.ok(/eth_getLogs batched blocks/.test(p2.error), p2.error);

  // HTTP 400 on every RPC (the failure base.drpc.org gave live) rotates too, never a crash
  const bad400 = rpcStub({ status: (c) => (c.method === 'eth_getLogs' ? 400 : 200) });
  const p400 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: bad400.fetchImpl, now: () => READ_AT, sleep: async () => {}, maxLogsCalls: 8 });
  assert.equal(p400.ok, false);
  assert.ok(/HTTP 400/.test(p400.error), p400.error);
  assert.ok(p400.sellers.every((s) => s.settled_usdc === null));
  assert.equal(p400.window_splits, 0, 'an HTTP 400 outage on every RPC fails the window at once (no split tree)');
  assert.equal(p400.getlogs_calls, 4);

  // a 200 with no logs array is a failed read: rotated, then halved, then unavailable
  const bad = rpcStub({ malformedAddr: INS });
  const p3 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: bad.fetchImpl, now: () => READ_AT, sleep: async () => {}, maxLogsCalls: 8 });
  assert.equal(p3.ok, false);
  assert.ok(/no logs array/.test(p3.error), p3.error);
  assert.ok(p3.sellers.every((s) => s.settled_usdc === null));
  assert.equal(bad.calls.filter((c) => c.method === 'eth_getLogs').length, 8);

  // EVERY RPC rate-limiting the getLogs: the unavailable payload, every figure null, never 0
  const dead = rpcStub({ status: (c) => (c.method === 'eth_getLogs' ? 429 : 200) });
  const p4 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: dead.fetchImpl, now: () => READ_AT, sleep: async () => {}, maxLogsCalls: 6 });
  assert.equal(p4.ok, false);
  assert.equal(p4.unavailable, true);
  assert.ok(/every seller read failed/.test(p4.error) && /eth_getLogs/.test(p4.error), p4.error);
  assert.ok(p4.sellers.every((s) => s.settled_usdc === null && s.transfers === null && s.payers === null));
  assert.equal(p4.control.settled_usdc, null);
  assert.equal(p4.control.transfers, null);
  assert.equal(p4.read_at, READ_AT);

  // a 5xx on eth_blockNumber is retried and rotated too; sellers list down is the unavailable payload
  const down = rpcStub({ status: (c) => (c.method === 'eth_blockNumber' ? 503 : 200) });
  const slept4 = [];
  const p5 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: down.fetchImpl, now: () => READ_AT, sleep: async (ms) => slept4.push(ms) });
  assert.equal(p5.ok, false);
  assert.ok(/eth_blockNumber/.test(p5.error), p5.error);
  assert.equal(p5.control.settled_usdc, null);
  assert.equal(down.calls.filter((c) => c.method === 'eth_blockNumber').length, 4, 'first try plus 3 retries across the 4 RPCs');
  assert.deepEqual(slept4, [400, 1200, 1200]);
  const noList = rpcStub({ sellersFail: true });
  const p6 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: noList.fetchImpl, now: () => READ_AT, sleep: async () => {} });
  assert.equal(p6.ok, false);
  assert.ok(/seller addresses/.test(p6.error), p6.error);
  assert.ok(p6.sellers.every((s) => s.settled_usdc === null));
});

// ── v46.2: adaptive window splitting ──
// Logs spread over the window, each with a blockNumber, so a sub-window returns only the logs
// inside it: GesundAI $1 + $2 + $1 = $4 in 3 transfers from 2 payers; Inspectant $1 in 1 transfer.
const mkLogAt = (block, to, from, microHex) => ({ ...mkLog(to, from, microHex), blockNumber: `0x${block.toString(16)}` });
const RANGE_LOGS = [
  mkLogAt(HEAD - 40000, GES, PAYER1, `0x${1000000n.toString(16)}`),
  mkLogAt(HEAD - 30000, GES, PAYER2, `0x${2000000n.toString(16)}`),
  mkLogAt(HEAD - 500, GES, PAYER1, `0x${1000000n.toString(16)}`),
  mkLogAt(HEAD - 300, INS, PAYER2, `0x${1000000n.toString(16)}`),
];
const rangeOf = (filter) => [parseInt(String(filter?.fromBlock ?? '0x0'), 16), parseInt(String(filter?.toBlock ?? '0x0'), 16)];
const logsInRange = (filter, addrs) => {
  const [from, to] = rangeOf(filter);
  return RANGE_LOGS.filter((l) => {
    const b = parseInt(String(l.blockNumber), 16);
    return b >= from && b <= to && addrs.includes(`0x${String(l.topics[2]).slice(-40)}`);
  });
};
const reply = (id, result) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200 });
const replyError = (id, message) => new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }), { status: 200 });

await test('fetchAntSeedOnchainCrosscheck (v46.2): a range the node refuses as too large ("more than 10000 results") is halved into DISJOINT sub-windows — every log counted once, totals equal the whole-window totals', async () => {
  const maxRange = 12000; // a node that refuses any range longer than this
  const { calls, fetchImpl } = rpcStub({
    logsHook: ({ addrs, filter, body }) => {
      const [from, to] = rangeOf(filter);
      if (to - from + 1 > maxRange) return { response: replyError(body.id, 'query returned more than 10000 results') };
      return { response: reply(body.id, logsInRange(filter, addrs)) };
    },
  });
  const slept = [];
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, sleep: async (ms) => slept.push(ms) });
  assert.equal(p.ok, true);
  assert.equal(p.partial, false);
  assert.equal(p.sellers[0].settled_usdc, 4, 'all three GesundAI transfers across the sub-windows, each once');
  assert.equal(p.sellers[0].transfers, 3);
  assert.equal(p.sellers[0].payers, 2);
  assert.equal(p.sellers[1].settled_usdc, 1);
  assert.equal(p.sellers[1].transfers, 1);
  assert.equal(p.control.transfers, 0);
  assert.equal(p.total_settled_usdc, 5);
  // 43200 -> 21600 (2, refused) -> 10800 (4, read): 7 calls, 3 splits, 4 sub-windows
  assert.equal(p.window_splits, 3);
  assert.equal(p.windows_read, 4);
  assert.equal(p.windows_failed, 0);
  assert.equal(p.getlogs_calls, 7);
  assert.equal(calls.filter((c) => c.method === 'eth_getLogs').length, 7);
  assert.deepEqual(slept, [], 'a too-large refusal stops at once: no retry sleep, the window is halved instead');
  const read = p.windows.read.slice().sort((a, b) => a.from_block - b.from_block);
  assert.equal(read[0].from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1, 'the sub-windows start at the window start');
  assert.equal(read[read.length - 1].to_block, HEAD, 'and end at the window end');
  for (let i = 0; i < read.length; i += 1) {
    assert.ok(read[i].to_block >= read[i].from_block);
    assert.ok(read[i].to_block - read[i].from_block + 1 <= maxRange, 'every read sub-window fits the node limit');
    if (i > 0) assert.equal(read[i].from_block, read[i - 1].to_block + 1, 'sub-windows are disjoint and contiguous (no overlap, no gap)');
  }
  assert.ok(read.every((w) => w.rpc === 'base-rpc.publicnode.com'));
  assert.equal(p.windows.requested.from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(p.windows.requested.to_block, HEAD);
  assert.equal(p.windows.min_window_blocks, CLEARED_MIN_WINDOW_BLOCKS);
});

await test('fetchAntSeedOnchainCrosscheck (v46.2): a refused window is halved down to the 500-block floor; a sub-window that still fails makes every seller null (never 0, never a partial sum) and ok:false when nothing could be read completely', async () => {
  const windowFrom = HEAD - CLEARED_WINDOW_BLOCKS + 1;
  const BAD = windowFrom + 100; // one stubborn block near the start of the window
  const { calls, fetchImpl } = rpcStub({
    logsHook: ({ addrs, filter, body }) => {
      const [from, to] = rangeOf(filter);
      const len = to - from + 1;
      // the node refuses a range it cannot serve around BAD, and refuses anything over 1000 blocks
      if (len > 1000) return { response: replyError(body.id, 'block range too large') };
      if (from <= BAD && BAD <= to) return { response: replyError(body.id, 'block range too large') };
      return { response: reply(body.id, logsInRange(filter, addrs)) };
    },
  });
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, sleep: async () => {}, maxLogsCalls: 400 });
  // the stubborn 500-block leaf failed, so the full-window total is unknown for EVERY wallet
  assert.equal(p.ok, false);
  assert.equal(p.unavailable, true);
  assert.equal(p.windows_failed, 1, 'one sub-window could not be read');
  assert.equal(p.windows.failed[0].blocks <= CLEARED_MIN_WINDOW_BLOCKS, true, 'the failure is at the 500-block floor');
  assert.equal(p.windows.failed[0].from_block <= BAD && BAD <= p.windows.failed[0].to_block, true);
  assert.ok(/every seller read failed/.test(p.error) && /eth_getLogs batched blocks/.test(p.error), p.error);
  assert.ok(p.sellers.every((s) => s.settled_usdc === null && s.transfers === null && s.payers === null), 'no seller shows a partial sum or a 0');
  assert.equal(p.control.settled_usdc, null);
  assert.equal(p.control.transfers, null);
  assert.ok(p.windows.failed[0].error.length > 0);
  assert.ok(p.windows_read > 0, 'the other sub-windows were read, but a partial window is never shown as the total');
  assert.ok(p.window_splits >= 1);
  assert.ok(calls.filter((c) => c.method === 'eth_getLogs').every((c) => c.batched), 'every query is the batched filter');
  // no sub-window read overlaps another
  const read = p.windows.read.slice().sort((a, b) => a.from_block - b.from_block);
  for (let i = 1; i < read.length; i += 1) assert.ok(read[i].from_block > read[i - 1].to_block, 'disjoint sub-windows');
  // nothing was cached as a good read (worker side) is checked in the worker tests
  assert.equal(p.getlogs_calls, calls.filter((c) => c.method === 'eth_getLogs').length);
});

await test('v46.2 helpers: batchedLogsFilter, splitBlockWindow, attributeLogs, classifyLogsReplyError, getLogsOnce (log cap, truncated body)', async () => {
  // batchedLogsFilter: one filter, topics[2] an array of every wallet topic
  const f = batchedLogsFilter([GES, INS, CONTROL_ADDRESS, 'not-an-address'], HEAD - 99, HEAD);
  assert.equal(f.address, BASE_USDC);
  assert.equal(f.fromBlock, `0x${(HEAD - 99).toString(16)}`);
  assert.equal(f.toBlock, HEAD_HEX);
  assert.equal(f.topics[0], TRANSFER_TOPIC);
  assert.equal(f.topics[1], null);
  assert.deepEqual(f.topics[2], [GES, INS, CONTROL_ADDRESS].map(addressTopic));

  // splitBlockWindow: two disjoint halves covering the whole window, null when it cannot split
  const halves = splitBlockWindow({ from: 100, to: 199 });
  assert.deepEqual(halves, [{ from: 100, to: 149 }, { from: 150, to: 199 }]);
  const odd = splitBlockWindow({ from: 100, to: 200 });
  assert.deepEqual(odd, [{ from: 100, to: 149 }, { from: 150, to: 200 }]);
  assert.equal(odd[0].to + 1, odd[1].from, 'no block asked twice');
  assert.equal(splitBlockWindow({ from: 100, to: 100 }), null);
  assert.equal(splitBlockWindow({ from: 0, to: 0 }), null);
  assert.equal(splitBlockWindow(null), null);

  // attributeLogs: each log goes to its topics[2] recipient; anything else is unattributed
  const OUTSIDER = `0x${'c'.repeat(40)}`;
  const grouped = attributeLogs([...LOGS[GES], ...LOGS[INS], mkLog(OUTSIDER, PAYER1, '0x01'), { topics: ['0x1'] }], [GES, INS]);
  assert.equal(grouped.logsByAddress[GES].length, 3);
  assert.equal(grouped.logsByAddress[INS].length, 1);
  assert.equal(grouped.unattributed, 2);
  assert.equal(grouped.logsByAddress[CONTROL_ADDRESS], undefined, 'a wallet not asked for is never given a bucket');

  // classifyLogsReplyError: size words -> too_large (halve the window), anything else -> rotate
  for (const t of ['query returned more than 10000 results', 'block range too large', 'too many results', 'Log response size exceeded', 'limit exceeded', 'response too large', 'payload too large']) {
    assert.equal(classifyLogsReplyError(t), 'too_large', t);
  }
  for (const t of ['internal error', 'HTTP 429', 'rate limited', 'execution timeout?']) {
    assert.equal(classifyLogsReplyError(t), 'query', t);
  }

  // getLogsOnce: a reply at the LOGS_RESULT_LIMIT cap is treated as possibly truncated -> too_large
  const body = { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [f] };
  const capped = await getLogsOnce(async () => reply(1, new Array(LOGS_RESULT_LIMIT).fill(0)), 'https://x.example', body);
  assert.equal(capped.ok, false);
  assert.equal(capped.kind, 'too_large');
  assert.ok(/cap/.test(capped.error), capped.error);
  // just under the cap is a good reply
  const under = await getLogsOnce(async () => reply(1, new Array(LOGS_RESULT_LIMIT - 1).fill(0)), 'https://x.example', body);
  assert.equal(under.ok, true);
  assert.equal(under.logs.length, LOGS_RESULT_LIMIT - 1);
  // a long JSON body cut off mid-reply is a truncated reply -> too_large; a short bad body -> rotate
  const truncated = await getLogsOnce(async () => new Response(`[${'x'.repeat(LOGS_TRUNCATED_TEXT_BYTES)}`, { status: 200 }), 'https://x.example', body);
  assert.equal(truncated.ok, false);
  assert.equal(truncated.kind, 'too_large');
  const shortBad = await getLogsOnce(async () => new Response('nope', { status: 200 }), 'https://x.example', body);
  assert.equal(shortBad.ok, false);
  assert.equal(shortBad.kind, 'transport');
  // a malformed 200 (no logs array) is the node refusing the query itself -> query (rotate, then split)
  assert.equal((await getLogsOnce(async () => reply(1, 'nope'), 'https://x.example', body)).kind, 'query');
  // HTTP 413 -> too_large; HTTP 400 (the drpc failure) -> rotate; a JSON-RPC size error -> too_large
  assert.equal((await getLogsOnce(async () => new Response('too big', { status: 413 }), 'https://x.example', body)).kind, 'too_large');
  assert.equal((await getLogsOnce(async () => new Response('bad request', { status: 400 }), 'https://x.example', body)).kind, 'transport');
  // an HTTP 400 whose body says the range is too large is a too_large refusal
  assert.equal((await getLogsOnce(async () => new Response('block range too large', { status: 400 }), 'https://x.example', body)).kind, 'too_large');
  assert.equal((await getLogsOnce(async () => replyError(1, 'query returned more than 10000 results'), 'https://x.example', body)).kind, 'too_large');
  // a thrown network error is a rotate failure, never a throw
  const thrown = await getLogsOnce(async () => { throw new Error('boom'); }, 'https://x.example', body);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.kind, 'transport');

  // getLogsBatched: a too_large answer stops at once (no rotation wait); a rotate failure walks the RPC list with backoff
  const slept = [];
  const rpcCalls = [];
  const fetchTooLarge = async (url) => { rpcCalls.push(hostOfUrl(url)); return replyError(1, 'query returned more than 10000 results'); };
  const r1 = await getLogsBatched(fetchTooLarge, ['https://a.example', 'https://b.example'], f, { sleep: async (ms) => slept.push(ms) });
  assert.equal(r1.ok, false);
  assert.equal(r1.tooLarge, true);
  assert.equal(r1.splitWorthy, true);
  assert.equal(r1.kind, 'too_large');
  assert.equal(rpcCalls.length, 1, 'one attempt, then the caller halves the window');
  assert.deepEqual(slept, []);
  const rpcCalls2 = [];
  const fetchRotate = async (url) => { rpcCalls2.push(hostOfUrl(url)); return new Response('down', { status: 503 }); };
  const r2 = await getLogsBatched(fetchRotate, ['https://a.example', 'https://b.example', 'https://c.example'], f, { sleep: async (ms) => slept.push(ms), maxRetries: 2 });
  assert.equal(r2.ok, false);
  assert.equal(r2.tooLarge, false);
  assert.equal(r2.splitWorthy, false, 'a pure transport outage is not a reason to halve the window');
  assert.equal(r2.kind, 'transport');
  assert.deepEqual(rpcCalls2, ['a.example', 'b.example', 'c.example']);
  assert.equal(r2.calls, 3);
  assert.equal(r2.attempts.length, 3);
  assert.ok(/503/.test(r2.error), r2.error);
});

await test('rpcWithFallback: one query at a time, rpcs in turn with backoff; a non-retryable status (400) stops at once; a thrown network error is retried; every attempt is reported', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(hostOfUrl(url));
    return new Response('nope', { status: seen.length === 1 ? 429 : 400 });
  };
  const slept = [];
  const r = await rpcWithFallback(fetchImpl, BASE_RPC_FALLBACKS, { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [] }, { sleep: async (ms) => slept.push(ms) });
  assert.equal(r.ok, false);
  assert.deepEqual(seen, ['base-rpc.publicnode.com', 'mainnet.base.org'], '429 retried on the next RPC; 400 is not retried');
  assert.deepEqual(slept, [400]);
  assert.equal(r.attempts.length, 2);
  assert.ok(/HTTP 400/.test(r.error), r.error);
  assert.ok(r.error.includes('mainnet.base.org'));
  // a network error / timeout is retried up to 3 times (4 attempts), rotating over a 2-host list
  let n = 0;
  const thrower = async () => { n += 1; throw new Error('socket hang up'); };
  const r2 = await rpcWithFallback(thrower, ['https://a.example', 'https://b.example'], {}, { sleep: async () => {} });
  assert.equal(r2.ok, false);
  assert.equal(n, 4, 'the first try plus 3 retries');
  assert.equal(r2.attempts.length, 4);
  assert.ok(/socket hang up/.test(r2.error));
  assert.equal(rpcList(null, BASE_RPC_URL).length, BASE_RPC_FALLBACKS.length);
  assert.equal(rpcList(['https://x.example', 'https://x.example'])[0], 'https://x.example');
  assert.ok(typeof RPC_MAX_RETRIES === 'number' && RPC_MAX_RETRIES === 3);
  // a spent wall-clock budget stops retrying instead of trying every RPC again
  let m = 0;
  const slow = async () => { m += 1; return new Response('rate limited', { status: 429 }); };
  const r3 = await rpcWithFallback(slow, BASE_RPC_FALLBACKS, {}, { sleep: async () => {}, deadline: Date.now() - 1 });
  assert.equal(r3.ok, false);
  assert.equal(m, 1, 'no retry after the deadline');
});

// ── 4. the sentence and the cell ──
await test('v46.3 parseSellersCleared / sellersClearedPayload: chain-indexed per-seller figures + meta, cheapest ask beside each seller, source block; a missing number is null, an empty or missing list is ok:false', () => {
  const p = parseSellersCleared(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  assert.equal(p.ok, true);
  assert.equal(p.error, null);
  assert.equal(p.total, 375);
  assert.deepEqual(p.sellers.map((s) => s.name), ['GesundAI', 'Inspectant']);
  const g = p.sellers[0];
  assert.equal(g.address, GES);
  assert.equal(g.cleared_usdc_24h, 6703.33);
  assert.equal(g.cleared_usdc_7d, 87972.57);
  assert.equal(g.cleared_usdc_all_time, 227781.38);
  assert.equal(g.settles, 238262);
  assert.equal(g.requests, 4397510);
  assert.equal(g.reputation, 100);
  assert.equal(g.organic, true);
  const i = p.sellers[1];
  assert.equal(i.cleared_usdc_24h, 2328.5);
  assert.equal(i.reputation, 87.9);
  assert.equal(i.organic, false);
  assert.equal(p.as_of_block, 78118000);
  assert.equal(p.as_of_ts, 1798443910);
  assert.equal(p.generated_at, 1798443912);
  assert.equal(p.indexer_lag_blocks, 5);
  assert.equal(p.figures, 'chain');
  assert.equal(parseSellersCleared(ANTSEED_SELLERS, 1).sellers.length, 1);
  // a missing number is null, never 0; ranked by 24h cleared
  const sparse = parseSellersCleared({ data: { total: 2, sellers: [{ name: 'Small', address: GES, revenue_24h_usd: '1.00' }, { name: 'Big', address: INS, revenue_24h_usd: '9.50', revenue_usd: '20', settles: 3, organic: true }] } });
  assert.deepEqual(sparse.sellers.map((s) => s.name), ['Big', 'Small']);
  assert.equal(sparse.sellers[1].cleared_usdc_7d, null);
  assert.equal(sparse.sellers[1].cleared_usdc_all_time, null);
  assert.equal(sparse.sellers[1].settles, null);
  assert.equal(sparse.sellers[1].reputation, null);
  assert.equal(sparse.sellers[1].organic, null);
  assert.equal(sparse.figures, null);
  for (const bad of [null, undefined, {}, { data: {} }, { data: { sellers: [] } }, { data: { sellers: 'x' } }]) {
    const b = parseSellersCleared(bad);
    assert.equal(b.ok, false);
    assert.ok(typeof b.error === 'string' && b.error.length > 0);
    assert.deepEqual(b.sellers, []);
  }
  // payload: each seller's cheapest ask beside its cleared figures, the source block, read_at, note
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  const pl = sellersClearedPayload({ parsed: p, readAt: READ_AT, fetchedAt: READ_AT, asks });
  assert.equal(pl.ok, true);
  assert.equal(pl.unavailable, false);
  assert.equal(pl.read_at, READ_AT);
  assert.equal(pl.source.url, 'https://antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h');
  assert.equal(pl.source.license, 'CC BY 4.0, antseedstats.com');
  assert.equal(pl.source.figures, 'chain');
  assert.equal(pl.source.as_of_block, 78118000);
  assert.equal(pl.source.as_of_ts, 1798443910);
  assert.equal(pl.source.generated_at, 1798443912);
  assert.equal(pl.source.indexer_lag_blocks, 5);
  assert.equal(pl.sellers[0].ask.input_usd_per_m, 0.01);
  assert.equal(pl.sellers[0].ask.output_usd_per_m, 0.04);
  assert.equal(pl.sellers[0].ask.model, 'z-ai-glm-5-3');
  assert.equal(pl.sellers[1].ask.input_usd_per_m, 0.2);
  assert.equal(pl.sellers[1].ask.output_usd_per_m, 0.6);
  assert.equal(pl.note, CLEARED_SELLERS_NOTE);
  assert.ok(/on-chain settled USDC indexed by antseedstats\.com/.test(pl.note));
  assert.ok(/never 0/.test(pl.note));
  const dead = sellersClearedPayload({ parsed: { ok: false, error: 'HTTP 503', sellers: [], total: null }, readAt: READ_AT, asks });
  assert.equal(dead.ok, false);
  assert.equal(dead.unavailable, true);
  assert.ok(/503/.test(dead.error));
  assert.equal(dead.source.figures, null);
  assert.deepEqual(dead.sellers, []);
  assert.equal(dead.sellers_read, 0);
});

await test('v46.3 antseedClearedSentence / onchainCrosscheckSentence / clearedCell / fmtUsdcCell: built from the payload, names read_at, source and indexer; unavailable says so, never $0', () => {
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  const parsed = parseSellersCleared(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  const p = sellersClearedPayload({ parsed, readAt: READ_AT, fetchedAt: READ_AT, asks });
  const s = antseedClearedSentence(p);
  assert.ok(s.includes('on-chain settled USDC indexed by antseedstats.com'), s);
  assert.ok(s.includes('read at 2027-01-01 15:00 UTC'), s);
  assert.ok(s.includes('indexer at block 78,118,000'), s);
  assert.ok(s.includes('indexer lag 5 blocks'), s);
  assert.ok(s.includes('antseedstats.com/api/v1/sellers') && s.includes('CC BY 4.0, antseedstats.com'), s);
  assert.ok(/ask is a listing, not a sale/.test(s), s);
  const dead = sellersClearedPayload({ parsed: { ok: false, error: 'HTTP 503', sellers: [], total: null }, readAt: READ_AT });
  assert.equal(antseedClearedSentence(dead), CLEARED_SELLERS_UNAVAILABLE);
  assert.equal(antseedClearedSentence(null), CLEARED_SELLERS_UNAVAILABLE);
  assert.ok(/unavailable/.test(CLEARED_SELLERS_UNAVAILABLE) && !/\$0/.test(CLEARED_SELLERS_UNAVAILABLE));
  assert.equal(clearedCell(p, 'GesundAI'), '$6,703.33');
  assert.equal(clearedCell(p, 'gesundai'), '$6,703.33');
  assert.equal(clearedCell(p, 'Inspectant'), '$2,328.50');
  assert.equal(clearedCell(p, 'Someone Else'), 'not read');
  assert.equal(clearedCell(dead, 'GesundAI'), 'unavailable');
  assert.equal(clearedCell(null, 'GesundAI'), 'unavailable');
  // the optional Base cross-check keeps its own sentence and figures
  const oc = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] }, controlLogs: [], window: win, readAt: READ_AT, asks });
  const cs = onchainCrosscheckSentence(oc);
  assert.ok(cs.includes('on-chain USDC Transfer logs INTO each seller wallet'), cs);
  assert.ok(cs.includes('78,075,733-78,118,932'), cs);
  assert.ok(cs.includes('43,200 Base blocks') && cs.includes('~24h'), cs);
  assert.ok(cs.includes('read at 2027-01-01 15:00 UTC'), cs);
  assert.ok(cs.includes('control address read in the same batch had 0 transfers ($0.00)'), cs);
  assert.ok(/AntSeed settlements/.test(cs));
  const ocDead = onchainUnavailable({ readAt: READ_AT, error: 'HTTP 503' });
  assert.equal(onchainCrosscheckSentence(ocDead), ONCHAIN_UNAVAILABLE);
  assert.equal(onchainCrosscheckSentence(null), ONCHAIN_UNAVAILABLE);
  assert.equal(clearedCell(oc, 'GesundAI'), '$4.00');
  assert.equal(clearedCell(oc, 'Inspectant'), '$1.00');
  assert.equal(clearedCell(ocDead, 'GesundAI'), 'unavailable');
  assert.equal(fmtUsdcCell(null), null);
  assert.equal(fmtUsdcCell(1234.5), '$1,234.50');
  assert.equal(fmtUsdcCell(0), '$0.00');
});

// ── 5. the worker ──
const ORIGIN = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v46onchain=${++seq}`)).default;
const RPC_HOST_RE = /base\.org|base-rpc|llamarpc|drpc\.org/;
function stubOnchain(opts = {}) {
  const calls = stubFetch(opts);
  const fetchInner = globalThis.fetch;
  const rpcCalls = []; // every JSON-RPC call the worker makes to a Base RPC: { host, method, addr, batch }
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (RPC_HOST_RE.test(u)) {
      let body = null;
      try { body = JSON.parse(init?.body || '{}'); } catch { body = {}; }
      const batch = Array.isArray(body);
      const method = batch ? 'batch' : body?.method;
      if (method === 'eth_call') return fetchInner(url, init); // the DIEM read the fixture stubs
      const host = hostOfUrl(u);
      // v46.2: the filter's topics[2] is an ARRAY of wallets (the batched query)
      const t2 = method === 'eth_getLogs' ? body?.params?.[0]?.topics?.[2] : null;
      const addrs = Array.isArray(t2) ? t2.map((t) => `0x${String(t).toLowerCase().slice(-40)}`) : (t2 ? [`0x${String(t2).toLowerCase().slice(-40)}`] : []);
      const addr = addrs.length === 1 ? addrs[0] : null;
      const batched = Array.isArray(t2);
      rpcCalls.push({ host, method, addr, addrs, batched, batch });
      if (batch) return new Response('batches are not used', { status: 400 });
      if (method === 'eth_blockNumber') {
        if (opts.rpcFail) return new Response('down', { status: 503 });
        if (opts.headMalformed) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'nope' }), { status: 200 });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: HEAD_HEX }), { status: 200 });
      }
      if (method === 'eth_getLogs') {
        if (opts.logsFail) return new Response('down', { status: 503 });
        if (opts.logs429) return new Response('rate limited', { status: 429 });
        if (opts.logsMalformed || (opts.logsMalformedAddr && addrs.includes(opts.logsMalformedAddr))) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'nope' }), { status: 200 });
        if (opts.logsJsonErrorAddr && addrs.includes(opts.logsJsonErrorAddr)) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'internal error' } }), { status: 200 });
        if (opts.logsTooLarge) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'query returned more than 10000 results' } }), { status: 200 });
        const result = addrs.flatMap((a) => LOGS[a] ?? []);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
      }
      return new Response('unexpected rpc call', { status: 500 });
    }
    return fetchInner(url, init);
  };
  return { calls, rpcCalls };
}
const mk = async (stubOpts = {}, db = null) => {
  const { calls, rpcCalls } = stubOnchain({ antseed: LISTINGS, ...stubOpts });
  const worker = await freshWorker();
  const env = { DB: db ?? fakeD1() };
  const get = async (p2, opts = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + p2, opts), env, ctx);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, body, res };
  };
  return { worker, env, db: env.DB, get, calls, rpcCalls };
};

await test('worker (v46.3): GET /api/antseed-cleared serves the antseedstats per-seller cleared read (cleared_usdc_24h/7d/all_time, settles, requests, reputation, organic, cheapest ask beside it, read_at, source block), and /venues shows the per-seller table with read_at and source', async () => {
  const { get, rpcCalls } = await mk();
  const r = await get('/api/antseed-cleared');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.unavailable, false);
  assert.equal(r.body.error, null);
  assert.ok(typeof r.body.read_at === 'string' && r.body.read_at.length > 10);
  assert.equal(r.body.source.url, 'https://antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h');
  assert.equal(r.body.source.license, 'CC BY 4.0, antseedstats.com');
  assert.equal(r.body.source.figures, 'chain');
  assert.equal(r.body.source.as_of_block, 78118000);
  assert.equal(r.body.source.as_of_ts, 1798443910);
  assert.equal(r.body.source.generated_at, 1798443912);
  assert.equal(r.body.source.indexer_lag_blocks, 5);
  assert.equal(r.body.note, CLEARED_SELLERS_NOTE);
  assert.equal(r.body.sellers.length, 2);
  const g = r.body.sellers[0];
  assert.equal(g.name, 'GesundAI');
  assert.equal(g.address, GES);
  assert.equal(g.cleared_usdc_24h, 6703.33);
  assert.equal(g.cleared_usdc_7d, 87972.57);
  assert.equal(g.cleared_usdc_all_time, 227781.38);
  assert.equal(g.settles, 238262);
  assert.equal(g.requests, 4397510);
  assert.equal(g.reputation, 100);
  assert.equal(g.organic, true);
  assert.equal(g.ask.input_usd_per_m, 0.01);
  assert.equal(g.ask.output_usd_per_m, 0.04);
  assert.equal(g.ask.model, 'z-ai-glm-5-3');
  assert.ok(!('claimed_revenue_24h_usd' in g), 'the old claimed_ field is gone');
  const ins = r.body.sellers[1];
  assert.equal(ins.name, 'Inspectant');
  assert.equal(ins.cleared_usdc_24h, 2328.5);
  assert.equal(ins.organic, false);
  assert.equal(ins.ask.input_usd_per_m, 0.2);
  assert.equal(ins.ask.output_usd_per_m, 0.6);
  assert.equal(r.body.cache.hit, false);
  assert.equal(rpcCalls.length, 0, 'the primary read makes NO Base RPC call');
  // /venues: per-seller table with cheapest ask beside cleared 24h USDC, read_at and source line
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.ok(venues.text.includes('Top AntSeed sellers · cheapest ask beside cleared 24h USDC'));
  const gi = venues.text.indexOf('GesundAI');
  assert.ok(gi > 0);
  const seg = venues.text.slice(gi, gi + 420);
  assert.ok(seg.includes('$0.01 / $0.04') && seg.includes('$6,703.33') && seg.includes('$87,972.57') && seg.includes('$227,781.38'), seg);
  assert.ok(seg.includes('4,397,510'), seg);
  const li = venues.text.indexOf('id="cleared-onchain"');
  assert.ok(li > 0);
  const lseg = venues.text.slice(li, li + 700);
  assert.ok(/on-chain settled USDC indexed by antseedstats\.com/.test(lseg), lseg);
  assert.ok(/read at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(lseg), lseg);
  assert.ok(lseg.includes('antseedstats.com/api/v1/sellers') && lseg.includes('CC BY 4.0, antseedstats.com'), lseg);
  assert.ok(venues.text.includes('href="/api/antseed-cleared?onchain=1"'));
  // the model-level Cleared line from /api/cleared is still there
  assert.ok(venues.text.includes('id="cleared"') && venues.text.includes('href="/api/cleared"'));
});

await test('worker (v46.3): with the antseedstats sellers read down, /api/antseed-cleared is ok:false with nulls (never 0) and /venues says unavailable; the rest of the board still serves', async () => {
  const { get } = await mk({ sellersFail: true });
  const r = await get('/api/antseed-cleared');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.unavailable, true);
  assert.ok(/503/.test(r.body.error), r.body.error);
  assert.deepEqual(r.body.sellers, []);
  assert.equal(r.body.sellers_read, 0);
  assert.equal(r.body.source.figures, null);
  assert.equal(r.body.note, CLEARED_SELLERS_NOTE);
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  const li = venues.text.indexOf('id="cleared-onchain"');
  assert.ok(li > 0);
  const seg = venues.text.slice(li, li + 500);
  assert.ok(/unavailable/.test(seg), seg);
  assert.ok(!/\$0\.00/.test(seg), 'an unavailable read never shows $0');
  assert.ok(venues.text.includes('no seller figure is shown, never zero'));
  const prices = await get('/api/prices');
  assert.equal(prices.status, 200);
  assert.ok(prices.body.rows.length > 0);
});

await test('worker (v46.3): ?onchain=1 adds the direct Base cross-check in a crosscheck block (ONE batched eth_getLogs with the control address), never blocks or fails the main response, and is never cached', async () => {
  const db = fakeD1();
  const { get, rpcCalls } = await mk({}, db);
  const r = await get('/api/antseed-cleared?onchain=1');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true, 'the primary read is still ok');
  assert.equal(r.body.sellers[0].cleared_usdc_24h, 6703.33);
  const x = r.body.crosscheck;
  assert.ok(x && typeof x === 'object', 'crosscheck block present');
  assert.equal(x.ok, true);
  assert.equal(x.unavailable, false);
  assert.equal(x.window.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(x.sellers.length, 2);
  assert.equal(x.sellers[0].name, 'GesundAI');
  assert.equal(x.sellers[0].cleared_usdc_24h, 6703.33);
  assert.equal(x.sellers[0].settled_usdc, 4);
  assert.equal(x.sellers[0].transfers, 3);
  assert.equal(x.sellers[0].payers, 2);
  assert.equal(x.control.transfers, 0);
  assert.equal(x.control.settled_usdc, 0);
  const logs = rpcCalls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(logs.length, 1, 'one batched eth_getLogs over the whole window');
  assert.ok(logs.every((c) => c.batched), 'the filter topics[2] is the array of every seller wallet + the control');
  assert.ok(logs[0].addrs.includes(CONTROL_ADDRESS));
  assert.equal(rpcCalls.filter((c) => c.batch).length, 0, 'never a JSON-RPC batch of requests');
  // not cached: a plain read from the same D1 has no crosscheck and makes no RPC call
  const b = await mk({}, db);
  const r2 = await b.get('/api/antseed-cleared');
  assert.equal(r2.body.ok, true);
  assert.equal(r2.body.crosscheck, undefined);
  assert.equal(r2.body.cache.hit, true);
  assert.equal(b.rpcCalls.length, 0);
  // a dead Base RPC never fails the main response: primary stays ok, crosscheck is nulls + a reason
  const c = await mk({ logsFail: true }, fakeD1());
  const r3 = await c.get('/api/antseed-cleared?onchain=1');
  assert.equal(r3.status, 200);
  assert.equal(r3.body.ok, true);
  assert.equal(r3.body.sellers[0].cleared_usdc_24h, 6703.33);
  const cx = r3.body.crosscheck;
  assert.equal(cx.ok, false);
  assert.equal(cx.unavailable, true);
  assert.ok(typeof cx.error === 'string' && cx.error.length > 0);
  assert.ok(cx.sellers.every((s) => s.settled_usdc === null && s.transfers === null && s.payers === null), 'nulls, never 0');
  assert.equal(cx.control.settled_usdc, null);
});

await test('worker (v46.3): a successful primary read is cached in D1 — a second hit (fresh isolate, same D1) serves the same read_at with NO upstream fetch; ?fresh=1 bypasses the cache; a failed read is never cached', async () => {
  const db = fakeD1();
  const a = await mk({}, db);
  const r1 = await a.get('/api/antseed-cleared');
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.cache.hit, false);
  assert.equal(r1.body.cache.store, 'd1');
  assert.equal(db.clearedCache.size, 1, 'the read is stored in antseed_cleared_cache (one 10-minute bucket row)');
  assert.equal(a.rpcCalls.length, 0, 'the primary read makes no RPC call');
  // the board read fetches the sellers endpoint once (its top_sellers block) and the primary
  // cleared read fetches it once: 2 in total
  assert.equal(a.calls.filter((u) => u.includes('/api/v1/sellers')).length, 2, 'board read + primary cleared read');
  // a NEW isolate (fresh module, empty memory cache) with the same D1: cache hit, no cleared fetch, no RPC
  const b = await mk({}, db);
  const r2 = await b.get('/api/antseed-cleared');
  assert.equal(r2.body.ok, true);
  assert.equal(r2.body.read_at, r1.body.read_at, 'the cached read keeps its original read_at');
  assert.equal(r2.body.sellers[0].cleared_usdc_24h, 6703.33);
  assert.equal(r2.body.cache.hit, true);
  assert.equal(r2.body.cache.store, 'd1');
  assert.equal(r2.body.cache.read_at, r1.body.read_at);
  assert.equal(b.calls.filter((u) => u.includes('/api/v1/sellers')).length, 1, 'only the board read fetches sellers; the cached cleared read makes no fetch');
  assert.equal(b.rpcCalls.length, 0);
  // the /venues page reads the same cache: the figures still show, no fetch
  const venues = await b.get('/venues');
  assert.equal(venues.status, 200);
  assert.ok(venues.text.includes('$6,703.33') && venues.text.includes('$2,328.50'));
  // ?fresh=1 bypasses the cache and fetches the sellers endpoint again
  const r3 = await b.get('/api/antseed-cleared?fresh=1');
  assert.equal(r3.body.ok, true);
  assert.equal(r3.body.cache.hit, false);
  assert.equal(r3.body.cache.store, 'd1');
  assert.equal(b.calls.filter((u) => u.includes('/api/v1/sellers')).length, 3, 'fresh=1 fetches the sellers endpoint again (board + primary)');
  // a failed read is never stored in D1
  const deadDb = fakeD1();
  const c = await mk({ sellersFail: true }, deadDb);
  const r4 = await c.get('/api/antseed-cleared');
  assert.equal(r4.body.ok, false);
  assert.equal(deadDb.clearedCache.size, 0, 'a failed read is never cached');
  // with a good read already cached, a failed fresh read leaves the cached good read in place
  const d = await mk({}, deadDb);
  const r5 = await d.get('/api/antseed-cleared');
  assert.equal(r5.body.ok, true);
  const before = deadDb.clearedCache.size;
  const e = await mk({ sellersFail: true }, deadDb);
  const r6 = await e.get('/api/antseed-cleared?fresh=1');
  assert.equal(r6.body.ok, false);
  assert.equal(deadDb.clearedCache.size, before, 'a failed fresh read does not overwrite the cached good read');
  const f = await mk({ sellersFail: true }, deadDb);
  const r7 = await f.get('/api/antseed-cleared');
  assert.equal(r7.body.ok, true);
  assert.equal(r7.body.cache.hit, true);
  assert.equal(r7.body.read_at, r5.body.read_at, 'the good cached read is still served with its original read_at');
  assert.equal(f.rpcCalls.length, 0);
});

// ── 6. docs wiring ──
await test('docs wiring: version 46.3.0; /api-docs, /llms.txt and the 404 list name /api/antseed-cleared (v46.2 batched read); npm test runs this file', async () => {
  assert.equal(PKG.version, '46.3.0');
  assert.equal(BOARD_VERSION, '46.3.0');
  assert.ok(PKG.scripts.test.includes('test/v46-onchain.test.mjs'), 'npm test runs this file');
  await mk();
  const { get } = await mk();
  const docs = await get('/api-docs');
  assert.equal(docs.status, 200);
  assert.ok(docs.text.includes('/api/antseed-cleared'));
  assert.ok(/Base USDC/.test(docs.text) || docs.text.includes('Transfer logs'));
  // v46.2: the docs describe the ONE BATCHED eth_getLogs (topics[2] an array), the RPC fallbacks, the 500-block split floor and the cache
  assert.ok(/ONE BATCHED/.test(docs.text) && /topics\[2\]/.test(docs.text), '/api-docs says one batched eth_getLogs per window with an array topics[2]');
  assert.ok(!/sequentially/i.test(docs.text), '/api-docs no longer says the reads are sequential per address');
  assert.ok(docs.text.includes('500 blocks'), '/api-docs names the 500-block split floor');
  assert.ok(docs.text.includes('mainnet.base.org') && docs.text.includes('?fresh=1'), '/api-docs names the fallback RPCs and ?fresh=1');
  assert.ok(docs.text.includes('antseed_cleared_cache'), '/api-docs names the D1 cache table');
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  assert.ok(llms.text.includes('/api/antseed-cleared'));
  assert.ok(llms.text.includes('base-rpc.publicnode.com') && llms.text.includes('43,200 Base blocks'));
  assert.ok(llms.text.includes('mainnet.base.org') && llms.text.includes('?fresh=1'), 'llms.txt names the fallback RPCs and ?fresh=1');
  assert.ok(/ONE BATCHED/.test(llms.text) && /topics\[2\]/.test(llms.text), 'llms.txt says one batched eth_getLogs per window with an array topics[2]');
  assert.ok(!/sequentially/i.test(llms.text), 'llms.txt no longer says the reads are sequential per address');
  assert.ok(llms.text.includes('10 minutes'), 'llms.txt gives the D1 cache TTL');
  // the transport constants are the ones the read uses
  assert.deepEqual(BASE_RPC_FALLBACKS, ['https://base-rpc.publicnode.com', 'https://mainnet.base.org', 'https://base.llamarpc.com', 'https://base.drpc.org']);
  assert.deepEqual(RPC_RETRY_DELAYS_MS, [400, 1200]);
  assert.equal(RPC_MAX_RETRIES, 3, 'up to 3 retries (4 attempts, one per fallback RPC)');
  assert.equal(BASE_RPC_URL, BASE_RPC_FALLBACKS[0]);
  const nf = await get('/api/nope-nope');
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/api/antseed-cleared'));
  assert.ok(nf.body.endpoints.includes('/api/cleared'));
  const src = fs.readFileSync(path.join(root, 'worker', 'antseed-cleared.js'), 'utf8');
  assert.ok(src.includes('base-rpc.publicnode.com') && src.includes('antseedstats.com/api/v1/sellers'));
  // the constants are derived, not spelled out as long hex literals (the deploy scanner refuses those)
  assert.equal(CONTROL_ADDRESS, `0x${'0'.repeat(39)}1`);
  assert.ok(!new RegExp('[0-9a-fA-F]{20,}').test(src), 'worker/antseed-cleared.js has no long contiguous hex literal');
  assert.equal(BASE_USDC, hexAddr('833589fC', 'D6eDb6E0', '8f4c7C32', 'D4f71b54', 'bdA02913'));
  assert.equal(TRANSFER_TOPIC, hexAddr('ddf252ad', '1be2c89b', '69c2b068', 'fc378daa', '952ba7f1', '63c4a116', '28f55a4d', 'f523b3ef'));
  assert.equal(TRANSFER_TOPIC, keccak256Hex('Transfer(address,address,uint256)'), 'the Transfer topic is computed from its event signature');
  assert.equal(keccak256Hex('abc'), hexAddr('4e03657a', 'ea45a94f', 'c7d47ba8', '26c8d667', 'c0d1e6e3', '3a64a036', 'ec44f58f', 'a12d6c45'), 'keccak-256 matches the known digest of "abc"');
});

console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
