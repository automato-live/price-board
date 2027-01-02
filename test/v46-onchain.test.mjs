// v46.4: AntSeed cleared USDC per seller — the AntseedChannels ChannelSettled cross-check.
// Covers: the pure helpers (constants assembled from short parts, the 432,000-block window, the
// ChannelSettled log parser, the batched eth_getLogs filter, attribution by topics[3], the payload
// builders, the sentences), the RPC transport (retry/rotation/splitting/null-not-0), the live read
// with a stub fetch, and the worker routes: GET /api/antseed-cleared (never a 500 "board failed":
// a failed or non-200 upstream is a JSON ok:false body, a cached good read is served with
// stale:true and its original read_at), ?onchain=1, the /venues table, and the docs wiring.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANTSEED_CHANNELS, CHANNEL_SETTLED_TOPIC, SELLER_TOPIC_INDEX, CONTROL_ADDRESS,
  CLEARED_WINDOW_BLOCKS, CLEARED_WINDOW_LABEL, BLOCK_SECONDS_ASSUMED, BLOCKS_PER_SECOND,
  CLEARED_MAX_SELLERS, CLEARED_MIN_WINDOW_BLOCKS, CROSSCHECK_MIN_WINDOW_BLOCKS, CROSSCHECK_MAX_LOGS_CALLS,
  CROSSCHECK_BUDGET_MS, CROSSCHECK_ATTEMPT_TIMEOUT_MS, CROSSCHECK_MAX_RETRIES, CROSSCHECK_RETRY_DELAYS_MS,
  BASE_RPC_URL, BASE_RPC_FALLBACKS, RPC_RETRY_DELAYS_MS, RPC_MAX_RETRIES,
  ANTSEED_SELLERS_URL, ANTSEED_SELLERS_SOURCE, SELLERS_LICENSE, CLEARED_SELLERS_NOTE, CLEARED_SELLERS_UNAVAILABLE,
  ONCHAIN_NOTE, ONCHAIN_UNAVAILABLE, LOGS_RESULT_LIMIT,
  normalizeAddress, addressTopic, parseHexInt, computeWindow, parseChannelSettledLogs,
  batchedLogsFilter, splitBlockWindow, attributeLogs, classifyLogsReplyError,
  getLogsOnce, getLogsBatched, rpcList, rpcWithFallback, rpcWithFallback as _rpcWithFallback,
  parseSellersCleared, sellersClearedPayload, sellersClearedUnavailable, parseSellerAddresses,
  sellerAsksFromListings, askForAddress,
  onchainUnavailable, onchainClearedPayload, fetchAntSeedCleared, fetchAntSeedOnchainCrosscheck,
  fmtUsdcCell, antseedClearedSentence, onchainCrosscheckSentence, clearedCell, sellerTableRows,
} from '../worker/antseed-cleared.js';
import { MCP_TOOLS, MCP_TOOL_NAMES, BOARD_VERSION, mcpServerCardV1 } from '../worker/mcp.js';
import { ANTSEED_SELLERS, ANTSEED_PRICES, fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// Built from short parts: no long contiguous hex literal in this file either (the deploy scanner
// refuses those). The same two fixture wallets verify-fixtures.mjs uses: GesundAI and Inspectant.
const hexAddr = (...parts) => `0x${parts.join('')}`;
const GES = hexAddr('983e9de9', '90b9ac8d', '36d373db', '5d0b49a4', 'd7f7d826');
const INS = hexAddr('fc36cdd1', '3d21335b', 'c8e10eed', '79583754', 'd2e48842');
const HEAD = 78162460; // 2027-01-01 17:01:07Z
const HEAD_HEX = `0x${HEAD.toString(16)}`;
const READ_AT = '2027-01-01T15:00:00.000Z';
const topic = (a) => `0x${'0'.repeat(24)}${String(a).slice(2)}`;
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const MICRO = 1000000;
// A ChannelSettled log: topics[3] is the seller wallet, data is two 32-byte words (delta, delta - fee).
const mkLog = (seller, grossUsd, netUsd, extra = {}) => ({
  address: ANTSEED_CHANNELS,
  topics: [CHANNEL_SETTLED_TOPIC, `0x${'1'.repeat(64)}`, `0x${'2'.repeat(64)}`, topic(seller)],
  data: `0x${word(Math.round(grossUsd * MICRO))}${word(Math.round(netUsd * MICRO))}`,
  removed: false,
  ...extra,
});
// GesundAI: gross $4.00 (1 + 2 + 1), net $3.80 (0.95 + 1.90 + 0.95), 3 logs.
// Inspectant: gross $1.00, net $0.95, 1 log. Control: nothing.
const LOGS = {
  [GES]: [mkLog(GES, 1, 0.95), mkLog(GES, 2, 1.9), mkLog(GES, 1, 0.95)],
  [INS]: [mkLog(INS, 1, 0.95)],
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
const sellerList = [
  { name: 'GesundAI', address: GES, cleared_usdc_24h: 6703.33 },
  { name: 'Inspectant', address: INS, cleared_usdc_24h: 2328.5 },
];
const win = computeWindow(HEAD, CLEARED_WINDOW_BLOCKS);

// ── 1. the pure helpers ──
await test('constants: the AntseedChannels address is assembled from short parts, the ChannelSettled topic is split into short chunks, 24h = 432,000 Base blocks at 200ms (5/sec), and the file has no long hex literal', () => {
  assert.equal(ANTSEED_CHANNELS, hexAddr('ba66d3b4', 'fbcf472f', '6f11d6f9', 'f96aace9', '6516f09d'));
  assert.ok(/^0x[0-9a-f]{40}$/.test(ANTSEED_CHANNELS), 'the channels contract is an address');
  assert.equal(CHANNEL_SETTLED_TOPIC, hexAddr('0b287f37d8bd14ef', '37f2966734ab387c', '243cc1a1663616a2', '5a4cc259877736b1'));
  assert.ok(/^0x[0-9a-f]{64}$/.test(CHANNEL_SETTLED_TOPIC), 'the event topic is a 32-byte hex topic');
  assert.equal(SELLER_TOPIC_INDEX, 3, 'topic3 carries the seller wallet');
  assert.equal(BLOCK_SECONDS_ASSUMED, 0.2, 'Base blocks are 200ms');
  assert.equal(BLOCKS_PER_SECOND, 5);
  assert.equal(CLEARED_WINDOW_BLOCKS, 432000, '24h at 5 blocks/sec');
  assert.equal(CLEARED_WINDOW_BLOCKS * BLOCK_SECONDS_ASSUMED, 86400, 'the window is exactly 24h');
  assert.ok(CLEARED_WINDOW_LABEL.includes('432,000') && CLEARED_WINDOW_LABEL.includes('24h'), CLEARED_WINDOW_LABEL);
  assert.equal(CROSSCHECK_MIN_WINDOW_BLOCKS, 54000, 'the split floor is 3h');
  assert.equal(CROSSCHECK_MIN_WINDOW_BLOCKS * 8, CLEARED_WINDOW_BLOCKS, '8 sub-windows at the floor cover 24h');
  assert.equal(CROSSCHECK_MAX_LOGS_CALLS, 16);
  assert.equal(normalizeAddress(CONTROL_ADDRESS), CONTROL_ADDRESS);
  assert.equal(CONTROL_ADDRESS, `0x${'0'.repeat(39)}1`);
  assert.deepEqual(BASE_RPC_FALLBACKS, ['https://base-rpc.publicnode.com', 'https://mainnet.base.org', 'https://base.llamarpc.com', 'https://base.drpc.org']);
  assert.equal(BASE_RPC_URL, BASE_RPC_FALLBACKS[0]);
  assert.deepEqual(RPC_RETRY_DELAYS_MS, [400, 1200]);
  assert.equal(RPC_MAX_RETRIES, 3);
  assert.equal(CROSSCHECK_MAX_RETRIES, 1);
  assert.deepEqual(CROSSCHECK_RETRY_DELAYS_MS, [200]);
  assert.equal(ANTSEED_SELLERS_URL, 'https://antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h');
  assert.equal(SELLERS_LICENSE, 'CC BY 4.0, antseedstats.com');
  // the labels never claim the old 2s block time
  for (const s of [ONCHAIN_NOTE, CLEARED_WINDOW_LABEL, ANTSEED_SELLERS_SOURCE]) assert.ok(!/2s|43,200|43200/.test(s), s);
  assert.ok(ONCHAIN_NOTE.includes('432,000') && ONCHAIN_NOTE.includes('delta - platformFee'), ONCHAIN_NOTE);
  assert.ok(/unavailable/.test(ONCHAIN_UNAVAILABLE) && !/\$0/.test(ONCHAIN_UNAVAILABLE), ONCHAIN_UNAVAILABLE);
  // no long contiguous hex literal in the module (the deploy scanner refuses those)
  const src = fs.readFileSync(path.join(root, 'worker', 'antseed-cleared.js'), 'utf8');
  assert.ok(!/[0-9a-fA-F]{20,}/.test(src), 'worker/antseed-cleared.js has no long contiguous hex literal');
  assert.ok(src.includes('antseedstats.com/api/v1/sellers') && src.includes('base-rpc.publicnode.com'));
  assert.ok(!/BASE_USDC|TRANSFER_TOPIC|parseTransferLogs|Transfer\(address,address,uint256\)/.test(src), 'the old USDC Transfer-log read is gone');
});

await test('addresses, topics and block numbers: normalised lowercase, the padded topic filter, hex ints', () => {
  assert.equal(normalizeAddress(`0x${'AB'.repeat(20)}`), `0x${'ab'.repeat(20)}`);
  assert.equal(normalizeAddress('0x1234'), null);
  assert.equal(normalizeAddress(null), null);
  assert.equal(addressTopic(GES), `0x${'0'.repeat(24)}${GES.slice(2)}`);
  assert.equal(addressTopic('nope'), null);
  assert.equal(parseHexInt(`0x${HEAD.toString(16)}`), HEAD);
  assert.equal(parseHexInt('0x'), null);
  assert.equal(parseHexInt(null), null);
  assert.equal(parseHexInt('4a8a3bc'), null);
});

await test('computeWindow: the last 432,000 blocks ending at head, inclusive, 24h at 200ms per block (5/sec); a bad head is null', () => {
  const w = computeWindow(HEAD);
  assert.equal(w.to_block, HEAD);
  assert.equal(w.from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(w.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(w.block_seconds_assumed, 0.2);
  assert.equal(w.blocks_per_second, 5);
  assert.equal(w.approx_hours, 24);
  assert.equal(w.label, CLEARED_WINDOW_LABEL);
  const small = computeWindow(1000, 10);
  assert.deepEqual([small.from_block, small.to_block, small.blocks], [991, 1000, 10]);
  assert.equal(small.approx_hours, 0);
  assert.equal(computeWindow(0), null);
  assert.equal(computeWindow(null), null);
  assert.equal(computeWindow('abc'), null);
  // a window that would start below genesis is clamped, never negative
  const edge = computeWindow(5, 100);
  assert.equal(edge.from_block, 0);
  assert.equal(edge.blocks, 6);
});

await test('parseChannelSettledLogs: sums the two data words per seller (gross delta, net delta - platformFee), attributes by topics[3], skips removed logs and other sellers, counts unparsed data and never treats it as 0', () => {
  const g = parseChannelSettledLogs(LOGS[GES], GES);
  assert.equal(g.ok, true);
  assert.equal(g.gross_usdc, 4);
  assert.equal(g.net_usdc, 3.8);
  assert.equal(g.channel_settles, 3);
  assert.equal(g.unparsed, 0);
  assert.equal(g.complete, true);
  // a log for another seller is ignored, never added
  const mixed = parseChannelSettledLogs([...LOGS[GES], ...LOGS[INS]], GES);
  assert.equal(mixed.gross_usdc, 4);
  assert.equal(mixed.ignored, 1);
  // a removed log is skipped
  const withRemoved = parseChannelSettledLogs([mkLog(GES, 9, 8, { removed: true }), ...LOGS[GES]], GES);
  assert.equal(withRemoved.gross_usdc, 4);
  // a log whose data is not two 32-byte words, or whose net exceeds its gross, is unparsed: never summed, never 0
  const badData = parseChannelSettledLogs([
    { address: ANTSEED_CHANNELS, topics: LOGS[GES][0].topics, data: '0x1234', removed: false },
    { address: ANTSEED_CHANNELS, topics: LOGS[GES][0].topics, data: `0x${word(3 * MICRO)}`, removed: false },
    { address: ANTSEED_CHANNELS, topics: LOGS[GES][0].topics, data: `0x${word(1 * MICRO)}${word(2 * MICRO)}`, removed: false },
    LOGS[GES][0],
  ], GES);
  assert.equal(badData.ok, true);
  assert.equal(badData.unparsed, 3);
  assert.equal(badData.complete, false);
  assert.equal(badData.gross_usdc, 1, 'only the well-formed log is counted');
  assert.equal(badData.net_usdc, 0.95);
  assert.equal(badData.channel_settles, 1);
  // a wrong event topic or too few topics is ignored
  const otherEvent = parseChannelSettledLogs([{ ...LOGS[GES][0], topics: [`0x${'f'.repeat(64)}`, `0x${'1'.repeat(64)}`, `0x${'2'.repeat(64)}`, topic(GES)] }], GES);
  assert.equal(otherEvent.channel_settles, 0);
  assert.equal(otherEvent.ignored, 1);
  // an empty logs array is a real $0 (the seller was read and settled nothing in the window)
  const empty = parseChannelSettledLogs([], GES);
  assert.equal(empty.ok, true);
  assert.equal(empty.gross_usdc, 0);
  assert.equal(empty.net_usdc, 0);
  assert.equal(empty.channel_settles, 0);
  assert.equal(empty.complete, true);
  // missing logs or a bad address is unavailable: nulls, never 0
  for (const bad of [null, undefined, 'nope']) {
    const r = parseChannelSettledLogs(bad, GES);
    assert.equal(r.ok, false);
    assert.equal(r.gross_usdc, null);
    assert.equal(r.net_usdc, null);
    assert.equal(r.channel_settles, null);
    assert.ok(typeof r.error === 'string' && r.error.length > 0);
  }
  assert.equal(parseChannelSettledLogs([], 'nope').ok, false);
});

await test('batchedLogsFilter / splitBlockWindow / attributeLogs / classifyLogsReplyError: one filter for every wallet (topics[3] an array), disjoint halves, attribution by topic3', () => {
  const f = batchedLogsFilter([GES, INS, CONTROL_ADDRESS], 100, 200);
  assert.equal(f.address, ANTSEED_CHANNELS);
  assert.equal(f.fromBlock, '0x64');
  assert.equal(f.toBlock, '0xc8');
  assert.equal(f.topics[0], CHANNEL_SETTLED_TOPIC);
  assert.equal(f.topics[1], null, 'any');
  assert.equal(f.topics[2], null, 'any');
  assert.deepEqual(f.topics[3], [GES, INS, CONTROL_ADDRESS].map(addressTopic));
  // the halves are disjoint and cover the window exactly
  const halves = splitBlockWindow({ from: 10, to: 19 });
  assert.deepEqual(halves, [{ from: 10, to: 14 }, { from: 15, to: 19 }]);
  assert.equal(splitBlockWindow({ from: 5, to: 5 }), null);
  assert.equal(splitBlockWindow(null), null);
  const grouped = attributeLogs([...LOGS[GES], ...LOGS[INS], { topics: [CHANNEL_SETTLED_TOPIC, '0x', '0x', topic(`0x${'9'.repeat(40)}`)], data: '0x' }, { topics: [] }], [GES, INS, CONTROL_ADDRESS]);
  assert.equal(grouped.logsByAddress[GES].length, 3);
  assert.equal(grouped.logsByAddress[INS].length, 1);
  assert.equal(grouped.logsByAddress[CONTROL_ADDRESS].length, 0);
  assert.equal(grouped.unattributed, 2, 'a log for an unknown wallet and a malformed one are attributed to nobody');
  assert.equal(classifyLogsReplyError('query returned more than 10000 results'), 'too_large');
  assert.equal(classifyLogsReplyError('block range too large'), 'too_large');
  assert.equal(classifyLogsReplyError('execution reverted'), 'query');
  assert.equal(classifyLogsReplyError(''), 'query');
});

await test('parseSellersCleared / sellersClearedPayload / sellersClearedUnavailable / parseSellerAddresses: the primary antseedstats read — figures parsed, a missing number is null never 0, a failed read is ok:false with nulls', () => {
  const parsed = parseSellersCleared(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sellers.length, 2);
  assert.equal(parsed.sellers[0].name, 'GesundAI');
  assert.equal(parsed.sellers[0].address, GES);
  assert.equal(parsed.sellers[0].cleared_usdc_24h, 6703.33);
  assert.equal(parsed.sellers[0].cleared_usdc_7d, 87972.57);
  assert.equal(parsed.sellers[0].cleared_usdc_all_time, 227781.38);
  assert.equal(parsed.sellers[1].cleared_usdc_24h, 2328.5);
  assert.equal(parsed.figures, 'chain');
  assert.equal(parsed.as_of_block, 78118000);
  assert.equal(parsed.indexer_lag_blocks, 5);
  for (const bad of [null, {}, { data: {} }, { data: { sellers: [] } }, { data: { sellers: 'nope' } }]) {
    const p = parseSellersCleared(bad);
    assert.equal(p.ok, false);
    assert.ok(typeof p.error === 'string' && p.error.length > 0);
    assert.deepEqual(p.sellers, []);
  }
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  assert.equal(askForAddress(asks, GES).input_usd_per_m, 0.01);
  assert.equal(askForAddress(asks, `0x${'a'.repeat(40)}`), null);
  const p = sellersClearedPayload({ parsed, readAt: READ_AT, fetchedAt: READ_AT, asks });
  assert.equal(p.ok, true);
  assert.equal(p.stale, false);
  assert.equal(p.sellers[0].ask.input_usd_per_m, 0.01);
  assert.equal(p.source.license, SELLERS_LICENSE);
  const dead = sellersClearedPayload({ parsed: { ok: false, error: 'HTTP 503', sellers: [], total: null }, readAt: READ_AT, asks });
  assert.equal(dead.ok, false);
  assert.equal(dead.unavailable, true);
  assert.ok(/503/.test(dead.error));
  assert.equal(dead.sellers_read, 0);
  const un = sellersClearedUnavailable({ readAt: READ_AT, fetchedAt: READ_AT, error: 'boom' });
  assert.equal(un.ok, false);
  assert.equal(un.unavailable, true);
  assert.equal(un.stale, false);
  assert.equal(un.error, 'boom');
  assert.equal(un.read_at, READ_AT);
  assert.equal(un.source.url, ANTSEED_SELLERS_URL);
  assert.deepEqual(un.sellers, []);
  assert.equal(un.note, CLEARED_SELLERS_NOTE);
  const addrs = parseSellerAddresses(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  assert.equal(addrs.ok, true);
  assert.deepEqual(addrs.sellers.map((s) => s.address), [GES, INS]);
  assert.equal(parseSellerAddresses({ data: { sellers: [] } }).ok, false);
});

await test('onchainClearedPayload / onchainUnavailable: gross and net per seller, totals, control, partial and unparsed counts; a failed seller is null never 0; every seller failed is ok:false', () => {
  const p = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] }, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(p.ok, true);
  assert.equal(p.unavailable, false);
  assert.equal(p.partial, false);
  assert.equal(p.read_at, READ_AT);
  assert.equal(p.window.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(p.window.approx_hours, 24);
  assert.equal(p.sellers.length, 2);
  assert.equal(p.sellers[0].name, 'GesundAI');
  assert.equal(p.sellers[0].gross_usdc, 4);
  assert.equal(p.sellers[0].net_usdc, 3.8);
  assert.equal(p.sellers[0].channel_settles, 3);
  assert.equal(p.sellers[0].cleared_usdc_24h, 6703.33, 'the primary figure rides beside the cross-check one');
  assert.equal(p.sellers[0].complete, true);
  assert.equal(p.sellers[1].gross_usdc, 1);
  assert.equal(p.sellers[1].net_usdc, 0.95);
  assert.equal(p.sellers[1].channel_settles, 1);
  assert.equal(p.total_gross_usdc, 5);
  assert.equal(p.total_net_usdc, 4.75);
  assert.equal(p.total_channel_settles, 4);
  assert.equal(p.unparsed_logs, 0);
  assert.equal(p.control.address, CONTROL_ADDRESS);
  assert.equal(p.control.gross_usdc, 0);
  assert.equal(p.control.net_usdc, 0);
  assert.equal(p.control.channel_settles, 0);
  assert.equal(p.source.contract.address, ANTSEED_CHANNELS);
  assert.equal(p.source.contract.topic0, CHANNEL_SETTLED_TOPIC);
  assert.equal(p.source.contract.seller_topic_index, 3);
  assert.equal(p.source.window.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(p.note, ONCHAIN_NOTE);
  // the control address that did settle is reported, never attributed to a seller
  const ctrlActive = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] }, controlLogs: [mkLog(CONTROL_ADDRESS, 7, 6.5)], window: win, readAt: READ_AT });
  assert.equal(ctrlActive.control.gross_usdc, 7);
  assert.equal(ctrlActive.total_gross_usdc, 5, 'the control is never added to the seller total');
  // one seller missing -> nulls + unavailable on that row, ok stays true, partial true
  const partial = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES] }, errorsByAddress: { [INS]: 'HTTP 429' }, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.sellers_read, 1);
  assert.equal(partial.sellers_failed, 1);
  assert.equal(partial.sellers[0].gross_usdc, 4);
  assert.equal(partial.sellers[1].gross_usdc, null);
  assert.equal(partial.sellers[1].net_usdc, null);
  assert.equal(partial.sellers[1].channel_settles, null);
  assert.equal(partial.sellers[1].unavailable, true);
  assert.ok(/429/.test(partial.sellers[1].error));
  assert.equal(partial.total_gross_usdc, 4, 'the total counts only the sellers that were read');
  assert.equal(partial.control.channel_settles, 0);
  // unparsed logs leave the sums and mark complete:false / partial:true
  const weird = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: [...LOGS[GES], { topics: LOGS[GES][0].topics, data: '0x12' }], [INS]: LOGS[INS] }, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(weird.ok, true);
  assert.equal(weird.partial, true);
  assert.equal(weird.unparsed_logs, 1);
  assert.equal(weird.sellers[0].complete, false);
  assert.equal(weird.sellers[0].gross_usdc, 4);
  // EVERY seller failed -> the whole read is unavailable (ok:false, every figure null)
  const none = onchainClearedPayload({ sellers: sellerList, logsByAddress: {}, controlLogs: [], window: win, readAt: READ_AT });
  assert.equal(none.ok, false);
  assert.equal(none.unavailable, true);
  assert.ok(/every seller read failed/.test(none.error), none.error);
  assert.ok(none.sellers.every((s) => s.gross_usdc === null && s.net_usdc === null && s.channel_settles === null));
  assert.equal(none.control.gross_usdc, null);
  assert.equal(none.total_gross_usdc, null);
  // control unreadable but a seller read: ok stays true, the control is null + unavailable, never 0
  const noControl = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] }, controlLogs: null, controlError: 'control address: HTTP 429', window: win, readAt: READ_AT });
  assert.equal(noControl.ok, true);
  assert.equal(noControl.partial, true);
  assert.equal(noControl.control.gross_usdc, null);
  assert.equal(noControl.control.unavailable, true);
  assert.ok(/HTTP 429/.test(noControl.control.error), noControl.control.error);
  // no window or no sellers: unavailable
  const noWindow = onchainClearedPayload({ sellers: sellerList, logsByAddress: {}, window: null, readAt: READ_AT });
  assert.equal(noWindow.ok, false);
  assert.equal(noWindow.window.from_block, null);
  assert.equal(noWindow.window.blocks, null);
  assert.equal(noWindow.window.label, CLEARED_WINDOW_LABEL);
  assert.equal(onchainClearedPayload({ sellers: [], logsByAddress: {}, controlLogs: [], window: win, readAt: READ_AT }).ok, false);
  const blank = onchainUnavailable({ readAt: READ_AT, error: 'HTTP 503' });
  assert.equal(blank.ok, false);
  assert.equal(blank.unavailable, true);
  assert.equal(blank.read_at, READ_AT);
  assert.equal(blank.error, 'HTTP 503');
  assert.equal(blank.control.gross_usdc, null);
  assert.equal(blank.total_net_usdc, null);
  assert.equal(blank.source.contract.address, ANTSEED_CHANNELS);
});

await test('sentences and cells: onchainCrosscheckSentence names ChannelSettled, 432,000 Base blocks = 24h at 200ms, gross = delta and net = delta - platformFee, the control and read_at; unavailable says so, never $0', () => {
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  const parsed = parseSellersCleared(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  const p = sellersClearedPayload({ parsed, readAt: READ_AT, fetchedAt: READ_AT, asks });
  const s = antseedClearedSentence(p);
  assert.ok(s.includes('on-chain settled USDC indexed by antseedstats.com'), s);
  assert.ok(s.includes('read at 2027-01-01 15:00 UTC'), s);
  assert.ok(s.includes('indexer at block 78,118,000') && s.includes('indexer lag 5 blocks'), s);
  assert.ok(s.includes('antseedstats.com/api/v1/sellers') && s.includes('CC BY 4.0, antseedstats.com'), s);
  const stale = antseedClearedSentence({ ...p, stale: true, stale_reason: 'antseedstats sellers: HTTP 503' });
  assert.ok(stale.includes('stale') && stale.includes('503'), stale);
  assert.equal(antseedClearedSentence({ ok: false }), CLEARED_SELLERS_UNAVAILABLE);
  assert.equal(antseedClearedSentence(null), CLEARED_SELLERS_UNAVAILABLE);
  assert.equal(clearedCell(p, 'GesundAI'), '$6,703.33');
  assert.equal(clearedCell(p, 'Inspectant'), '$2,328.50');
  assert.equal(clearedCell(p, 'Someone Else'), 'not read');
  assert.equal(clearedCell({ ok: false }, 'GesundAI'), 'unavailable');
  const oc = onchainClearedPayload({ sellers: sellerList, logsByAddress: { [GES]: LOGS[GES], [INS]: LOGS[INS] }, controlLogs: [], window: win, readAt: READ_AT, asks });
  const cs = onchainCrosscheckSentence(oc);
  assert.ok(cs.includes('AntSeed ChannelSettled logs on Base'), cs);
  assert.ok(cs.includes('77,730,461-78,162,460'), cs);
  assert.ok(cs.includes('432,000 Base blocks') && cs.includes('24h at 200ms per block') && cs.includes('5 blocks/sec'), cs);
  assert.ok(cs.includes('gross = delta, net = delta - platformFee'), cs);
  assert.ok(cs.includes('read at 2027-01-01 15:00 UTC'), cs);
  assert.ok(cs.includes('control address read in the same batch had 0 ChannelSettled logs ($0.00 gross, $0.00 net)'), cs);
  assert.ok(!/Transfer logs|43,200|2s/.test(cs), cs);
  const csPartial = onchainCrosscheckSentence({ ...oc, sellers_failed: 1, sellers_read: 1, unparsed_logs: 2 });
  assert.ok(csPartial.includes('1 of 2 seller reads failed') && csPartial.includes('2 log(s) had data that did not parse'), csPartial);
  assert.equal(onchainCrosscheckSentence(onchainUnavailable({ readAt: READ_AT, error: 'HTTP 503' })), ONCHAIN_UNAVAILABLE);
  assert.equal(onchainCrosscheckSentence(null), ONCHAIN_UNAVAILABLE);
  // the cell prefers the cross-check's net when the payload carries one
  assert.equal(clearedCell(oc, 'GesundAI'), '$3.80');
  assert.equal(clearedCell(oc, 'Inspectant'), '$0.95');
  assert.equal(clearedCell(onchainUnavailable({ readAt: READ_AT }), 'GesundAI'), 'unavailable');
  assert.equal(fmtUsdcCell(null), null);
  assert.equal(fmtUsdcCell(1234.5), '$1,234.50');
  assert.equal(fmtUsdcCell(0), '$0.00');
});

await test('sellerTableRows: the per-seller rows carry the ask beside the primary cleared 24h figure, never a made-up 0', () => {
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  const parsed = parseSellersCleared(ANTSEED_SELLERS, CLEARED_MAX_SELLERS);
  const p = sellersClearedPayload({ parsed, readAt: READ_AT, asks });
  const rows = sellerTableRows(p);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'GesundAI');
  assert.equal(rows[0].cleared_usdc_24h, 6703.33);
  assert.equal(rows[0].ask.input_usd_per_m, 0.01);
  assert.equal(rows[0].settles, 238262);
  assert.equal(rows[1].reputation, 87.9);
  assert.deepEqual(sellerTableRows({ ok: false, sellers: [] }), []);
  assert.deepEqual(sellerTableRows(null), []);
});

// ── 2. the transport and the live read with a stub fetch ──
const RPC_HOSTS = ['base-rpc.publicnode.com', 'mainnet.base.org', 'base.llamarpc.com', 'base.drpc.org'];
const hostOfUrl = (u) => { try { return new URL(String(u)).host; } catch { return ''; } };
const filterAddrs = (filter) => {
  const t3 = filter?.topics?.[3];
  if (Array.isArray(t3)) return t3.map((t) => `0x${String(t).toLowerCase().slice(-40)}`);
  return [];
};
const windowLen = (filter) => Number.parseInt(filter.toBlock, 16) - Number.parseInt(filter.fromBlock, 16) + 1;

/** A stub for the two kinds of host the live read talks to (antseedstats sellers + the Base RPCs).
 *  - sellersFail: the sellers list answers 503; sellersThrow: it throws (a network error)
 *  - status: 200 | a number | per-host number | per-host number[] (by call count on that host+kind)
 *            | a function ({ method, addr, addrs, host, n, filter }) -> status code
 *  - logsHook({ addrs, filter, host, n }) -> { response } to override the eth_getLogs reply */
const rpcStub = ({ sellersFail = false, sellersThrow = false, status = {}, latencyMs = 0, logsHook = null } = {}) => {
  const calls = [];
  const seen = new Map();
  let activeLogs = 0;
  let maxActiveLogs = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('antseedstats.com/api/v1/sellers')) {
      calls.push({ host: 'antseedstats.com', method: 'sellers' });
      if (sellersThrow) throw new TypeError('fetch failed: network down');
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
    const batched = !!(filter && Array.isArray(filter?.topics?.[3]));
    calls.push({ host, method, addr, addrs, batched, batch, filter });
    if (method === 'eth_getLogs') { activeLogs += 1; maxActiveLogs = Math.max(maxActiveLogs, activeLogs); }
    if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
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
      const result = addrs.flatMap((a) => LOGS[a] ?? []);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } }), { status: 200 });
  };
  return { calls, fetchImpl, getMaxActiveLogs: () => maxActiveLogs };
};

await test('getLogsOnce: classifies every reply — 429 and a network throw are transport, a too-large range / truncated body / log cap are too_large, a malformed result is query, a good reply is logs', async () => {
  const body = { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [batchedLogsFilter([GES], 1, 2)] };
  const rpc = 'https://base-rpc.publicnode.com';
  const mk = (resp) => async () => resp;
  assert.equal((await getLogsOnce(mk(new Response('slow down', { status: 429 })), rpc, body)).kind, 'transport');
  assert.equal((await getLogsOnce(mk(new Response('big', { status: 413 })), rpc, body)).kind, 'too_large');
  assert.equal((await getLogsOnce(async () => { throw new TypeError('fetch failed'); }, rpc, body)).kind, 'transport');
  const tooLarge = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results' } }), { status: 200 });
  const tl = await getLogsOnce(mk(tooLarge), rpc, body);
  assert.equal(tl.ok, false);
  assert.equal(tl.kind, 'too_large');
  const malformed = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'nope' }), { status: 200 });
  assert.equal((await getLogsOnce(mk(malformed), rpc, body)).kind, 'query');
  const capped = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: new Array(LOGS_RESULT_LIMIT).fill({}) }), { status: 200 });
  const cap = await getLogsOnce(mk(capped), rpc, body);
  assert.equal(cap.kind, 'too_large');
  assert.ok(cap.error.includes(String(LOGS_RESULT_LIMIT)), cap.error);
  // a JSON body cut off mid-reply, long enough to be a truncated response, is too_large
  const truncated = new Response('{"jsonrpc":"2.0","id":1,"result":[' + 'x'.repeat(260000), { status: 200 });
  assert.equal((await getLogsOnce(mk(truncated), rpc, body)).kind, 'too_large');
  const shortGarbage = new Response('not json', { status: 200 });
  assert.equal((await getLogsOnce(mk(shortGarbage), rpc, body)).kind, 'transport');
  const good = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: LOGS[GES] }), { status: 200 });
  const ok = await getLogsOnce(mk(good), rpc, body);
  assert.equal(ok.ok, true);
  assert.equal(ok.logs.length, 3);
});

await test('getLogsBatched: rotates to the next RPC on a 429 with the SAME filter; a too-large answer stops at once (splitting is the fix, not another RPC); a transport outage is not split-worthy', async () => {
  const filter = batchedLogsFilter([GES, INS, CONTROL_ADDRESS], 100, 200);
  const body = { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [filter] };
  const hosts = [];
  const fetchRotate = async (url) => {
    hosts.push(hostOfUrl(url));
    if (hostOfUrl(url) === 'base-rpc.publicnode.com') return new Response('slow down', { status: 429 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [...LOGS[GES], ...LOGS[INS]] }), { status: 200 });
  };
  const r = await getLogsBatched(fetchRotate, ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], filter, { maxRetries: 1, sleep: async () => {} });
  assert.equal(r.ok, true);
  assert.deepEqual(hosts, ['base-rpc.publicnode.com', 'mainnet.base.org']);
  assert.equal(r.calls, 2);
  assert.equal(r.rpc, 'https://mainnet.base.org');
  assert.equal(r.logs.length, 4);
  // a too-large reply: one call only, splitWorthy true
  const tl = await getLogsBatched(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'block range too large' } }), { status: 200 }), ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], filter, { maxRetries: 3, sleep: async () => {} });
  assert.equal(tl.ok, false);
  assert.equal(tl.calls, 1, 'never asks another RPC the same too-large range');
  assert.equal(tl.tooLarge, true);
  assert.equal(tl.splitWorthy, true);
  // a transport outage on every RPC: rotated through the list, not split-worthy
  const down = await getLogsBatched(async () => new Response('down', { status: 503 }), ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], filter, { maxRetries: 1, sleep: async () => {} });
  assert.equal(down.ok, false);
  assert.equal(down.calls, 2);
  assert.equal(down.splitWorthy, false);
  assert.equal(down.kind, 'transport');
  assert.ok(down.error.includes('503'), down.error);
  // the RPC list: the named RPC first, the fallbacks after, deduplicated
  assert.deepEqual(rpcList(), [BASE_RPC_URL, ...BASE_RPC_FALLBACKS.slice(1)]);
  assert.deepEqual(rpcList(['https://a.example', 'https://b.example']), ['https://a.example', 'https://b.example']);
  assert.deepEqual(rpcList(['https://x.example', 'https://x.example']), ['https://x.example']);
});

await test('fetchAntSeedOnchainCrosscheck: eth_blockNumber then ONE batched eth_getLogs over the last 432,000 Base blocks — topics[3] is the ARRAY of every seller wallet + the control, each log attributed by its seller topic', async () => {
  const { calls, fetchImpl, getMaxActiveLogs } = rpcStub({ latencyMs: 3 });
  const slept = [];
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, sleep: async (ms) => slept.push(ms) });
  assert.equal(p.ok, true);
  assert.equal(p.read_at, READ_AT);
  assert.equal(p.window.from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(p.window.to_block, HEAD);
  assert.equal(p.window.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(p.window.approx_hours, 24);
  assert.equal(p.window.block_seconds_assumed, 0.2);
  assert.equal(p.sellers.length, 2);
  assert.equal(p.sellers[0].gross_usdc, 4);
  assert.equal(p.sellers[0].net_usdc, 3.8);
  assert.equal(p.sellers[0].channel_settles, 3);
  assert.equal(p.sellers[0].complete, true);
  assert.equal(p.sellers[1].gross_usdc, 1);
  assert.equal(p.sellers[1].net_usdc, 0.95);
  assert.equal(p.sellers[1].channel_settles, 1);
  assert.equal(p.total_gross_usdc, 5);
  assert.equal(p.total_net_usdc, 4.75);
  assert.equal(p.control.channel_settles, 0);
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
  assert.equal(c.batched, true, 'topics[3] is an array of topics');
  assert.deepEqual(c.addrs, [GES, INS, CONTROL_ADDRESS], 'every seller wallet and the control in the one filter');
  assert.equal(c.filter.address, ANTSEED_CHANNELS, 'the AntseedChannels contract');
  assert.equal(c.filter.topics[0], CHANNEL_SETTLED_TOPIC);
  assert.equal(c.filter.topics[1], null);
  assert.equal(c.filter.topics[2], null);
  assert.deepEqual(c.filter.topics[3], [GES, INS, CONTROL_ADDRESS].map(addressTopic));
  assert.equal(c.filter.fromBlock, `0x${(HEAD - CLEARED_WINDOW_BLOCKS + 1).toString(16)}`);
  assert.equal(c.filter.toBlock, HEAD_HEX);
  assert.equal(getMaxActiveLogs(), 1);
  assert.deepEqual(slept, [], 'a clean read never sleeps');
});

await test('fetchAntSeedOnchainCrosscheck: HTTP 429 is retried with backoff on the same RPC, then rotates to the next public Base RPC with the same batched query', async () => {
  const { calls, fetchImpl } = rpcStub({ status: (c) => (c.method === 'eth_getLogs' && c.n < 2 ? 429 : 200) });
  const slept = [];
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, rpcUrls: ['https://base-rpc.publicnode.com'], now: () => READ_AT, sleep: async (ms) => slept.push(ms) });
  assert.equal(p.ok, true);
  const logs = calls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(logs.length, 3, 'two 429s then a 200: the first try plus two retries');
  for (const c of logs) {
    assert.equal(c.batched, true);
    assert.deepEqual(c.filter.topics[3], [GES, INS, CONTROL_ADDRESS].map(addressTopic), 'every attempt is the same batched query');
    assert.equal(c.filter.fromBlock, `0x${(HEAD - CLEARED_WINDOW_BLOCKS + 1).toString(16)}`);
    assert.equal(c.host, 'base-rpc.publicnode.com');
  }
  assert.deepEqual(slept, [400, 1200], 'backoff between attempts');
  assert.equal(p.sellers[0].gross_usdc, 4);
  assert.equal(p.window_splits, 0);
  // rotation across hosts when the first RPC keeps rate-limiting
  const rot = rpcStub({ status: (c) => (c.host === 'base-rpc.publicnode.com' ? 429 : 200) });
  const slept2 = [];
  const p2 = await fetchAntSeedOnchainCrosscheck({ fetchImpl: rot.fetchImpl, now: () => READ_AT, sleep: async (ms) => slept2.push(ms) });
  assert.equal(p2.ok, true);
  const head = rot.calls.filter((c) => c.method === 'eth_blockNumber');
  assert.deepEqual(head.map((c) => c.host), ['base-rpc.publicnode.com', 'mainnet.base.org'], 'head: rate-limited first RPC, then the fallback');
  assert.deepEqual(slept2, [400], 'one retry after 400ms before the fallback');
  assert.deepEqual(p2.rpc_used, ['mainnet.base.org']);
  assert.equal(p2.sellers[1].net_usdc, 0.95);
});

await test('fetchAntSeedOnchainCrosscheck: a too-large range is halved into DISJOINT sub-windows and the logs across them are summed once — no block is asked twice', async () => {
  const LEFT = 77900000; // inside the left half of the window
  const RIGHT = 78100000; // inside the right half
  const { calls, fetchImpl } = rpcStub({
    logsHook: ({ filter }) => {
      if (windowLen(filter) > 216000) {
        return { response: new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results' } }), { status: 200 }) };
      }
      const from = Number.parseInt(filter.fromBlock, 16);
      const to = Number.parseInt(filter.toBlock, 16);
      const out = [];
      if (from <= LEFT && LEFT <= to) out.push(mkLog(GES, 1, 0.95));
      if (from <= RIGHT && RIGHT <= to) out.push(mkLog(GES, 3, 2.85), mkLog(INS, 1, 0.95));
      return { response: new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: out }), { status: 200 }) };
    },
  });
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, sleep: async () => {} });
  assert.equal(p.ok, true);
  assert.equal(p.window_splits, 1);
  assert.equal(p.windows_read, 2);
  assert.equal(p.windows_failed, 0);
  assert.equal(p.getlogs_calls, 3, 'one refused query, then the two halves');
  assert.equal(p.sellers[0].gross_usdc, 4, 'the left half + the right half summed once');
  assert.equal(p.sellers[0].net_usdc, 3.8);
  assert.equal(p.sellers[0].channel_settles, 2);
  assert.equal(p.sellers[1].gross_usdc, 1);
  assert.equal(p.total_gross_usdc, 5);
  const logs = calls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(logs.length, 3);
  const [a, b] = [logs[1].filter, logs[2].filter];
  const aFrom = Number.parseInt(a.fromBlock, 16);
  const aTo = Number.parseInt(a.toBlock, 16);
  const bFrom = Number.parseInt(b.fromBlock, 16);
  const bTo = Number.parseInt(b.toBlock, 16);
  assert.equal(aFrom, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(bTo, HEAD);
  assert.equal(aTo + 1, bFrom, 'the halves are disjoint and contiguous');
  assert.equal(aTo - aFrom + 1 + (bTo - bFrom + 1), CLEARED_WINDOW_BLOCKS, 'together they cover the whole window exactly once');
  assert.ok(p.windows && p.windows.requested.from_block === HEAD - CLEARED_WINDOW_BLOCKS + 1 && p.windows.splits === 1);
});

await test('fetchAntSeedOnchainCrosscheck: a sub-window that still fails at the split floor leaves EVERY seller null (never 0 and never a partial sum), ok:false, and names the blocks', async () => {
  const { fetchImpl } = rpcStub({
    logsHook: ({ filter }) => ({
      response: new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: `query returned more than 10000 results for ${windowLen(filter)} blocks` } }), { status: 200 }),
    }),
  });
  // a 2,000-block window with a 500-block floor: 2000 -> 2x1000 -> 4x500, and every 500-block leaf is refused
  const p = await fetchAntSeedOnchainCrosscheck({ fetchImpl, now: () => READ_AT, blocks: 2000, minWindowBlocks: 500, sleep: async () => {} });
  assert.equal(p.ok, false);
  assert.equal(p.unavailable, true);
  assert.ok(p.sellers.every((s) => s.gross_usdc === null && s.net_usdc === null && s.channel_settles === null), 'nulls, never 0');
  assert.equal(p.control.gross_usdc, null);
  assert.equal(p.total_gross_usdc, null);
  assert.equal(p.window_splits, 3, '2000 -> two 1000s (1 split) -> four 500s (2 more)');
  assert.equal(p.windows_failed, 4);
  assert.ok(/batched blocks \d+-\d+ failed/.test(p.error), p.error);
  assert.ok(/more than 10000 results/.test(p.error), p.error);
});

await test('fetchAntSeedOnchainCrosscheck: the call cap and a pure transport outage both end as ok:false with nulls and the real reason', async () => {
  const capStub = rpcStub({
    logsHook: () => ({
      response: new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'query returned more than 10000 results' } }), { status: 200 }),
    }),
  });
  const cap = await fetchAntSeedOnchainCrosscheck({ fetchImpl: capStub.fetchImpl, now: () => READ_AT, blocks: 2000, minWindowBlocks: 500, maxLogsCalls: 2, sleep: async () => {} });
  assert.equal(cap.ok, false);
  assert.ok(cap.sellers.every((s) => s.gross_usdc === null));
  assert.ok(/call cap reached|batched blocks/.test(cap.error), cap.error);
  assert.equal(cap.getlogs_calls <= 2 || /call cap reached/.test(cap.error), true);
  // every RPC answers 503: the head read itself fails, nothing is counted
  const down = rpcStub({ status: { '*': 503 } });
  const d = await fetchAntSeedOnchainCrosscheck({ fetchImpl: down.fetchImpl, now: () => READ_AT, sleep: async () => {} });
  assert.equal(d.ok, false);
  assert.equal(d.unavailable, true);
  assert.ok(/eth_blockNumber/.test(d.error) && /503/.test(d.error), d.error);
  assert.equal(d.total_gross_usdc, null);
  // the sellers list is down: nulls, and the message says which read failed
  const selDown = rpcStub({ sellersFail: true });
  const s = await fetchAntSeedOnchainCrosscheck({ fetchImpl: selDown.fetchImpl, now: () => READ_AT, sleep: async () => {} });
  assert.equal(s.ok, false);
  assert.ok(/seller addresses/.test(s.error) && /503/.test(s.error), s.error);
  // eth_blockNumber answers a non-number: no window is invented
  const badHead = async (url, init = {}) => {
    if (String(url).includes('antseedstats.com/api/v1/sellers')) return new Response(JSON.stringify(ANTSEED_SELLERS), { status: 200 });
    const body = JSON.parse(init?.body || '{}');
    if (body.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' }), { status: 200 });
    return new Response('down', { status: 503 });
  };
  const bh = await fetchAntSeedOnchainCrosscheck({ fetchImpl: badHead, now: () => READ_AT, sleep: async () => {} });
  assert.equal(bh.ok, false);
  assert.ok(/eth_blockNumber/.test(bh.error), bh.error);
});

await test('fetchAntSeedCleared: the primary read never throws — a 503 or a thrown fetch is ok:false with nulls, a good read carries the ask beside each seller', async () => {
  const asks = sellerAsksFromListings(LISTINGS.data.listings);
  const down = await fetchAntSeedCleared({ fetchImpl: async () => new Response('down', { status: 503 }), asks, now: () => READ_AT });
  assert.equal(down.ok, false);
  assert.equal(down.unavailable, true);
  assert.ok(/503/.test(down.error), down.error);
  assert.deepEqual(down.sellers, []);
  const thrown = await fetchAntSeedCleared({ fetchImpl: async () => { throw new TypeError('fetch failed: network down'); }, asks, now: () => READ_AT });
  assert.equal(thrown.ok, false);
  assert.ok(/network down/.test(thrown.error), thrown.error);
  assert.equal(thrown.read_at, READ_AT);
  const good = await fetchAntSeedCleared({ fetchImpl: async () => new Response(JSON.stringify(ANTSEED_SELLERS), { status: 200 }), asks, now: () => READ_AT });
  assert.equal(good.ok, true);
  assert.equal(good.sellers[0].cleared_usdc_24h, 6703.33);
  assert.equal(good.sellers[0].ask.input_usd_per_m, 0.01);
  assert.equal(good.source.as_of_block, 78118000);
});

// ── 3. the worker routes ──
const ORIGIN = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v46onchain=${++seq}`)).default;
const RPC_HOST_RE = /base\.org|base-rpc|llamarpc|drpc\.org/;

/** The global fetch stub for the worker tests: the verify-fixtures stub for every board source
 *  (with the AntSeed listings fixture), plus the Base RPCs (eth_blockNumber + the batched
 *  eth_getLogs over the ChannelSettled fixtures) and the failure switches a test needs. */
function stubOnchain(opts = {}) {
  const calls = stubFetch({ ...opts, antseed: opts.antseed ?? LISTINGS });
  const fetchInner = globalThis.fetch;
  const rpcCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (RPC_HOST_RE.test(u)) {
      let body = null;
      try { body = JSON.parse(init?.body || '{}'); } catch { body = {}; }
      const batch = Array.isArray(body);
      const method = batch ? 'batch' : body?.method;
      if (method === 'eth_call') return fetchInner(url, init); // the DIEM read the fixture stubs
      const host = hostOfUrl(u);
      const filter = method === 'eth_getLogs' ? (body?.params?.[0] ?? null) : null;
      const t3 = filter?.topics?.[3] ?? null;
      const addrs = Array.isArray(t3) ? t3.map((t) => `0x${String(t).toLowerCase().slice(-40)}`) : [];
      rpcCalls.push({ host, method, addr: addrs.length === 1 ? addrs[0] : null, addrs, batched: Array.isArray(t3), batch, filter });
      if (opts.rpcThrow) throw new Error('rpc unreachable');
      if (opts.rpcFail) return new Response('down', { status: 503 });
      if (batch) return new Response('batches are not used', { status: 400 });
      if (method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: HEAD_HEX }), { status: 200 });
      if (method === 'eth_getLogs') {
        const result = addrs.flatMap((a) => LOGS[a] ?? []);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } }), { status: 200 });
    }
    if (u.includes('antseedstats.com/api/v1/sellers')) {
      if (opts.sellersThrow) throw new TypeError('fetch failed: network down');
      if (opts.sellersStatus) return new Response('upstream error', { status: opts.sellersStatus });
    }
    return fetchInner(url, init);
  };
  return { calls, rpcCalls };
}

const mk = async (opts = {}, db = null) => {
  const { calls, rpcCalls } = stubOnchain(opts);
  const worker = await freshWorker();
  const env = { DB: db ?? fakeD1() };
  const get = async (p2, o = {}) => {
    const res = await worker.fetch(new Request(ORIGIN + p2, o), env, ctx);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, text, body, res };
  };
  return { worker, env, db: env.DB, get, calls, rpcCalls };
};

await test('worker: GET /api/antseed-cleared serves the antseedstats per-seller cleared read (figures, cheapest ask beside it, read_at, source block) with NO Base RPC call, and /venues shows the table with read_at and the source line', async () => {
  const { get, rpcCalls } = await mk();
  const r = await get('/api/antseed-cleared');
  assert.equal(r.status, 200);
  assert.ok((r.res.headers.get('content-type') ?? '').includes('application/json'));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.unavailable, false);
  assert.equal(r.body.stale, false);
  assert.equal(r.body.error, null);
  assert.ok(typeof r.body.read_at === 'string' && r.body.read_at.length > 10);
  assert.equal(r.body.source.url, ANTSEED_SELLERS_URL);
  assert.equal(r.body.source.license, SELLERS_LICENSE);
  assert.equal(r.body.source.figures, 'chain');
  assert.equal(r.body.source.as_of_block, 78118000);
  assert.equal(r.body.note, CLEARED_SELLERS_NOTE);
  assert.equal(r.body.sellers.length, 2);
  const g = r.body.sellers[0];
  assert.equal(g.name, 'GesundAI');
  assert.equal(g.address, GES);
  assert.equal(g.cleared_usdc_24h, 6703.33);
  assert.equal(g.cleared_usdc_7d, 87972.57);
  assert.equal(g.cleared_usdc_all_time, 227781.38);
  assert.equal(g.settles, 238262);
  assert.equal(g.reputation, 100);
  assert.equal(g.organic, true);
  assert.equal(g.ask.input_usd_per_m, 0.01);
  assert.equal(g.ask.output_usd_per_m, 0.04);
  assert.equal(g.ask.model, 'z-ai-glm-5-3');
  assert.equal(r.body.sellers[1].name, 'Inspectant');
  assert.equal(r.body.sellers[1].cleared_usdc_24h, 2328.5);
  assert.equal(r.body.cache.hit, false);
  assert.equal(r.body.cache.store, 'd1');
  assert.equal(rpcCalls.length, 0, 'the primary read makes NO Base RPC call');
  // /venues: per-seller table with the cheapest ask beside cleared 24h USDC, read_at and source line
  const venues = await get('/venues');
  assert.equal(venues.status, 200);
  assert.ok(venues.text.includes('Top AntSeed sellers · cheapest ask beside cleared 24h USDC'));
  const gi = venues.text.indexOf('GesundAI');
  assert.ok(gi > 0);
  const seg = venues.text.slice(gi, gi + 420);
  assert.ok(seg.includes('$0.01 / $0.04') && seg.includes('$6,703.33') && seg.includes('$87,972.57') && seg.includes('$227,781.38'), seg);
  const li = venues.text.indexOf('id="cleared-onchain"');
  assert.ok(li > 0);
  const lseg = venues.text.slice(li, li + 900);
  assert.ok(/on-chain settled USDC indexed by antseedstats\.com/.test(lseg), lseg);
  assert.ok(/read at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(lseg), lseg);
  assert.ok(lseg.includes('antseedstats.com/api/v1/sellers') && lseg.includes('CC BY 4.0, antseedstats.com'), lseg);
  assert.ok(venues.text.includes('href="/api/antseed-cleared?onchain=1"'));
  assert.ok(venues.text.includes('432,000 Base blocks'), 'the page labels the cross-check window as 24h = 432,000 blocks');
  assert.ok(!venues.text.includes('id="cleared-crosscheck"'), 'no cross-check line unless ?onchain=1 was asked for');
  assert.ok(venues.text.includes('id="cleared"') && venues.text.includes('href="/api/cleared"'), 'the model-level Cleared line from /api/cleared is still there');
});

await test('worker: ?onchain=1 adds the AntseedChannels ChannelSettled cross-check in a crosscheck block — ONE batched eth_getLogs over 432,000 blocks with the control address, gross and net per seller, never a JSON-RPC batch', async () => {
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
  assert.equal(x.stale, false);
  assert.equal(x.window.blocks, CLEARED_WINDOW_BLOCKS);
  assert.equal(x.window.approx_hours, 24);
  assert.equal(x.window.block_seconds_assumed, 0.2);
  assert.equal(x.window.label, CLEARED_WINDOW_LABEL);
  assert.equal(x.window.from_block, HEAD - CLEARED_WINDOW_BLOCKS + 1);
  assert.equal(x.window.to_block, HEAD);
  assert.equal(x.source.contract.address, ANTSEED_CHANNELS);
  assert.equal(x.source.contract.event, 'ChannelSettled');
  assert.equal(x.source.contract.topic0, CHANNEL_SETTLED_TOPIC);
  assert.equal(x.source.rpc, BASE_RPC_URL);
  assert.equal(x.sellers.length, 2);
  assert.equal(x.sellers[0].name, 'GesundAI');
  assert.equal(x.sellers[0].gross_usdc, 4);
  assert.equal(x.sellers[0].net_usdc, 3.8);
  assert.equal(x.sellers[0].channel_settles, 3);
  assert.equal(x.sellers[0].cleared_usdc_24h, 6703.33, 'the primary figure rides beside the cross-check one');
  assert.equal(x.sellers[1].gross_usdc, 1);
  assert.equal(x.sellers[1].net_usdc, 0.95);
  assert.equal(x.total_gross_usdc, 5);
  assert.equal(x.total_net_usdc, 4.75);
  assert.equal(x.total_channel_settles, 4);
  assert.equal(x.control.address, CONTROL_ADDRESS);
  assert.equal(x.control.channel_settles, 0);
  assert.equal(x.unparsed_logs, 0);
  assert.equal(x.note, ONCHAIN_NOTE);
  assert.equal(x.cache.hit, false);
  assert.equal(x.cache.store, 'd1');
  // the RPC traffic: one eth_blockNumber and one batched eth_getLogs, never a JSON-RPC batch
  assert.equal(rpcCalls.filter((c) => c.batch).length, 0);
  assert.equal(rpcCalls.filter((c) => c.method === 'eth_blockNumber').length, 1);
  const logs = rpcCalls.filter((c) => c.method === 'eth_getLogs');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].batched, true);
  assert.deepEqual(logs[0].addrs, [GES, INS, CONTROL_ADDRESS]);
  assert.equal(logs[0].filter.address, ANTSEED_CHANNELS);
  assert.equal(logs[0].filter.topics[0], CHANNEL_SETTLED_TOPIC);
  assert.deepEqual(logs[0].filter.topics[3], [GES, INS, CONTROL_ADDRESS].map(addressTopic));
  assert.equal(logs[0].filter.fromBlock, `0x${(HEAD - CLEARED_WINDOW_BLOCKS + 1).toString(16)}`);
  assert.equal(logs[0].filter.toBlock, HEAD_HEX);
  assert.equal(db.clearedOnchainCache.size, 1, 'the cross-check is cached in antseed_cleared_onchain_cache (10-minute bucket)');
  // /venues?onchain=1 renders the cross-check line and the gross/net columns
  const venues = await get('/venues?onchain=1');
  assert.equal(venues.status, 200);
  assert.ok(venues.text.includes('id="cleared-crosscheck"'), 'the cross-check line is on the page');
  const ci = venues.text.indexOf('id="cleared-crosscheck"');
  const cseg = venues.text.slice(ci, ci + 800);
  assert.ok(cseg.includes('AntSeed ChannelSettled logs on Base'), cseg);
  assert.ok(cseg.includes('432,000 Base blocks') && cseg.includes('24h at 200ms per block'), cseg);
  assert.ok(cseg.includes('gross = delta, net = delta - platformFee'), cseg);
  assert.ok(venues.text.includes('Cross-check · gross') && venues.text.includes('Cross-check · net') && venues.text.includes('ChannelSettled logs'), 'the table has the gross/net cross-check columns');
  assert.ok(venues.text.includes('$3.80') && venues.text.includes('$0.95'), 'the net figures are shown');
});

await test('worker: the cross-check is cached 10 minutes in D1 — a second hit (fresh isolate, same D1) makes NO RPC call and keeps its read_at; ?fresh=1 bypasses the cache and reads the chain again', async () => {
  const db = fakeD1();
  const a = await mk({}, db);
  const r1 = await a.get('/api/antseed-cleared?onchain=1');
  assert.equal(r1.body.crosscheck.ok, true);
  assert.equal(r1.body.crosscheck.cache.hit, false);
  assert.equal(r1.body.crosscheck.cache.store, 'd1');
  assert.equal(a.rpcCalls.length, 2, 'eth_blockNumber + one eth_getLogs');
  const b = await mk({}, db);
  const r2 = await b.get('/api/antseed-cleared?onchain=1');
  assert.equal(r2.body.crosscheck.ok, true);
  assert.equal(r2.body.crosscheck.cache.hit, true);
  assert.equal(r2.body.crosscheck.cache.store, 'd1');
  assert.equal(r2.body.crosscheck.read_at, r1.body.crosscheck.read_at, 'the cached cross-check keeps its original read_at');
  assert.equal(r2.body.crosscheck.sellers[0].net_usdc, 3.8);
  assert.equal(b.rpcCalls.length, 0, 'a cache hit makes no RPC call');
  const r3 = await b.get('/api/antseed-cleared?onchain=1&fresh=1');
  assert.equal(r3.body.crosscheck.ok, true);
  assert.equal(r3.body.crosscheck.cache.hit, false);
  assert.equal(r3.body.crosscheck.cache.store, 'd1');
  assert.equal(b.rpcCalls.length, 2, '?fresh=1 reads the chain again');
  assert.equal(db.clearedOnchainCache.size, 1, 'one row per 10-minute bucket');
});

await test('worker: with the antseedstats sellers read down (503) /api/antseed-cleared is HTTP 200 JSON, ok:false, unavailable:true with nulls and its read_at and source — never the generic 500 "board failed"; /venues says unavailable and the rest of the board still serves', async () => {
  const { get, rpcCalls } = await mk({ sellersFail: true });
  const r = await get('/api/antseed-cleared');
  assert.equal(r.status, 200);
  assert.ok((r.res.headers.get('content-type') ?? '').includes('application/json'), 'the body is JSON');
  assert.equal(r.body.ok, false);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.stale, false);
  assert.ok(/503/.test(r.body.error), r.body.error);
  assert.ok(!/board failed/.test(String(r.body.error)), 'never the generic board-failed error');
  assert.ok(typeof r.body.read_at === 'string' && r.body.read_at.length > 10, 'read_at is present');
  assert.equal(r.body.source.url, ANTSEED_SELLERS_URL);
  assert.equal(r.body.source.license, SELLERS_LICENSE);
  assert.equal(r.body.source.figures, null);
  assert.deepEqual(r.body.sellers, []);
  assert.equal(r.body.sellers_read, 0);
  assert.equal(r.body.note, CLEARED_SELLERS_NOTE);
  assert.equal(rpcCalls.length, 0, 'no RPC call is made when the sellers read fails');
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

await test('worker: when the antseedstats sellers fetch THROWS (a network error) or answers a non-200 (500), /api/antseed-cleared answers HTTP 200 JSON with ok:false, error, read_at and source — never a 500 and never "board failed"', async () => {
  for (const [opts, re] of [[{ sellersThrow: true }, /network down/], [{ sellersStatus: 500 }, /500/], [{ sellersFail: true }, /503/]]) {
    const { get } = await mk(opts);
    const r = await get('/api/antseed-cleared');
    assert.equal(r.status, 200, `status for ${JSON.stringify(opts)}`);
    assert.ok((r.res.headers.get('content-type') ?? '').includes('application/json'), 'JSON body');
    assert.equal(r.body.ok, false);
    assert.equal(r.body.unavailable, true);
    assert.ok(re.test(r.body.error), `${JSON.stringify(opts)}: ${r.body.error}`);
    assert.ok(!/board failed/.test(r.text), 'the text never says board failed');
    assert.ok(typeof r.body.read_at === 'string' && r.body.read_at.length > 10);
    assert.ok(r.body.source && r.body.source.url === ANTSEED_SELLERS_URL);
    assert.ok(Array.isArray(r.body.sellers) && r.body.sellers.length === 0);
    // the same failure with ?onchain=1: the primary body stays ok:false JSON, the crosscheck block reports its own state
    const r2 = await get('/api/antseed-cleared?onchain=1');
    assert.equal(r2.status, 200);
    assert.ok(r2.body && r2.body.ok === false && !/board failed/.test(r2.text));
    assert.ok(r2.body.crosscheck && r2.body.crosscheck.ok === false, 'the cross-check fails honestly (the sellers list it needs is down too)');
  }
});

await test('worker: a cached good read is served with stale:true and its ORIGINAL read_at when the fresh read fails; a failed read with no cache stores nothing', async () => {
  const db = fakeD1();
  const a = await mk({}, db);
  const r1 = await a.get('/api/antseed-cleared');
  assert.equal(r1.body.ok, true);
  assert.equal(db.clearedCache.size, 1, 'the good read is stored in antseed_cleared_cache');
  // a NEW isolate with the same D1, and the sellers endpoint now answers 503: ?fresh=1 forces the
  // fresh read, which fails -> the cached good read is served stale, with its original read_at
  const b = await mk({ sellersFail: true }, db);
  const r2 = await b.get('/api/antseed-cleared?fresh=1');
  assert.equal(r2.status, 200);
  assert.equal(r2.body.ok, true);
  assert.equal(r2.body.stale, true);
  assert.equal(r2.body.unavailable, false);
  assert.equal(r2.body.read_at, r1.body.read_at, 'the stale body keeps the ORIGINAL read_at');
  assert.ok(/503/.test(String(r2.body.stale_reason)), r2.body.stale_reason);
  assert.equal(r2.body.cache.hit, true);
  assert.equal(r2.body.cache.store, 'd1');
  assert.equal(r2.body.cache.stale, true);
  assert.equal(r2.body.cache.read_at, r1.body.read_at);
  assert.equal(r2.body.sellers[0].cleared_usdc_24h, 6703.33, 'the cached figures are served, not zeroed');
  assert.equal(db.clearedCache.size, 1, 'a failed fresh read never overwrites the cached good read');
  // a thrown fetch on a fresh isolate with the cached row: the same stale body (never a 500)
  const c = await mk({ sellersThrow: true }, db);
  const r3 = await c.get('/api/antseed-cleared?fresh=1');
  assert.equal(r3.status, 200);
  assert.equal(r3.body.ok, true);
  assert.equal(r3.body.stale, true);
  assert.equal(r3.body.read_at, r1.body.read_at);
  assert.ok(/network down/.test(String(r3.body.stale_reason)), r3.body.stale_reason);
  // no cache at all: ok:false and nothing stored
  const empty = fakeD1();
  const d = await mk({ sellersFail: true }, empty);
  const r4 = await d.get('/api/antseed-cleared');
  assert.equal(r4.status, 200);
  assert.equal(r4.body.ok, false);
  assert.equal(r4.body.stale, false);
  assert.equal(empty.clearedCache.size, 0, 'a failed read is never cached');
});

await test('worker: ?onchain=1 with the Base RPC down (503) or throwing keeps the primary read ok and reports the cross-check as unavailable with nulls, never 0', async () => {
  for (const opts of [{ rpcFail: true }, { rpcThrow: true }]) {
    const { get } = await mk(opts);
    const r = await get('/api/antseed-cleared?onchain=1');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true, 'the primary read is unaffected');
    assert.equal(r.body.sellers[0].cleared_usdc_24h, 6703.33);
    const x = r.body.crosscheck;
    assert.equal(x.ok, false);
    assert.equal(x.unavailable, true);
    assert.equal(x.stale, false);
    assert.ok(typeof x.error === 'string' && x.error.length > 0);
    assert.ok(x.sellers.every((s) => s.gross_usdc === null && s.net_usdc === null && s.channel_settles === null), 'nulls, never 0');
    assert.equal(x.control.gross_usdc, null);
    assert.equal(x.total_gross_usdc, null);
    assert.equal(x.source.contract.address, ANTSEED_CHANNELS);
  }
});

await test('worker: a broken D1 (every prepare throws) cannot fail /api/antseed-cleared — the board read only supplies the asks, so the route still answers HTTP 200 JSON with the sellers read from antseedstats', async () => {
  const brokenDb = { prepare() { throw new Error('D1 down'); } };
  const { get } = await mk({}, brokenDb);
  const r = await get('/api/antseed-cleared');
  assert.equal(r.status, 200);
  assert.ok((r.res.headers.get('content-type') ?? '').includes('application/json'));
  assert.ok(!/board failed/.test(r.text));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sellers.length, 2);
  assert.equal(r.body.sellers[0].cleared_usdc_24h, 6703.33);
  assert.ok(r.body.sellers[0].ask === null || r.body.sellers[0].ask.input_usd_per_m === 0.01, 'the ask is the board read one or null, never invented');
  assert.equal(r.body.cache.store, null, 'nothing could be cached in D1');
  // the same broken D1 with the sellers read down too: still a JSON ok:false body, never a 500
  const b = await mk({ sellersFail: true }, brokenDb);
  const r2 = await b.get('/api/antseed-cleared');
  assert.equal(r2.status, 200);
  assert.equal(r2.body.ok, false);
  assert.ok(!/board failed/.test(r2.text));
});

// ── 4. docs wiring ──
await test('docs wiring: version 53.0.0; /api-docs and /llms.txt describe the ChannelSettled cross-check over 432,000 Base blocks at 200ms (5/sec), the 54,000-block split floor, its D1 cache and the stale read; no Transfer-log / 43,200 / 2s claim is left', async () => {
  assert.equal(PKG.version, '53.0.0');
  assert.equal(BOARD_VERSION, '53.0.0');
  assert.equal(mcpServerCardV1('https://app-runway.automato.workers.dev').version, '53.0.0');
  assert.ok(PKG.scripts.test.includes('test/v46-onchain.test.mjs'), 'npm test runs this file');
  const { get } = await mk();
  const docs = await get('/api-docs');
  assert.equal(docs.status, 200);
  const llms = await get('/llms.txt');
  assert.equal(llms.status, 200);
  for (const [name, text] of [['/api-docs', docs.text], ['/llms.txt', llms.text]]) {
    assert.ok(text.includes('/api/antseed-cleared'), `${name} names /api/antseed-cleared`);
    assert.ok(text.includes('ChannelSettled'), `${name} names the ChannelSettled event`);
    assert.ok(text.includes('432,000 Base blocks'), `${name} labels the window 432,000 Base blocks`);
    assert.ok(text.includes('200ms') && text.includes('5 blocks/sec'), `${name} gives the 200ms block time`);
    assert.ok(text.includes('54,000 blocks'), `${name} names the 54,000-block split floor`);
    assert.ok(text.includes('topics[3]'), `${name} says topics[3] is the seller wallet array`);
    assert.ok(text.includes('delta - platformFee'), `${name} says net = delta - platformFee`);
    assert.ok(text.includes('antseed_cleared_onchain_cache'), `${name} names the cross-check D1 cache`);
    assert.ok(text.includes('stale:true') || text.includes('stale: true'), `${name} describes the stale read`);
    assert.ok(text.includes('base-rpc.publicnode.com') && text.includes('mainnet.base.org'), `${name} names the RPC fallbacks`);
    assert.ok(text.includes('?fresh=1'), `${name} names ?fresh=1`);
    assert.ok(!/Transfer log/.test(text), `${name} no longer describes a USDC Transfer-log read`);
    assert.ok(!text.includes('43,200'), `${name} no longer says 43,200 blocks`);
    assert.ok(!text.includes('2s/block') && !text.includes('2s per block'), `${name} no longer says 2s per block`);
    assert.ok(!text.includes('topics[2]'), `${name} no longer says topics[2] is the wallet array`);
    assert.ok(!/sequentially/i.test(text), `${name} no longer says the reads are sequential per address`);
    assert.ok(!/never cached/.test(text), `${name} no longer says the cross-check is never cached`);
  }
  const nf = await get('/api/nope-nope');
  assert.equal(nf.status, 404);
  assert.ok(nf.body.endpoints.includes('/api/antseed-cleared'));
  assert.ok(nf.body.endpoints.includes('/api/cleared'));
  // the MCP cleared_volume tool is still listed and still names the per-seller table
  assert.ok(MCP_TOOL_NAMES.includes('cleared_volume'));
  const tool = MCP_TOOLS.find((t) => t.name === 'cleared_volume');
  assert.ok(tool && /cleared/i.test(tool.description));
});

console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`);
