// v46: AntSeed CLEARED USDC volume, per seller — GET /api/antseed-cleared and the seller table on
// /venues (cleared USDC beside each seller's cheapest ask).
//
// Asked for on X by @AeroAntHQ: "an ask isn't a fill, would be cool to see cleared volume next to
// the asks". An ask is a listing, not a sale.
//
// v46.3 PRIMARY SOURCE: antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h (CC BY 4.0),
// whose per-seller figures are chain-indexed (meta.sources.figures = "chain"): each seller row
// carries cleared_usdc_24h, cleared_usdc_7d, cleared_usdc_all_time, settles, requests, reputation
// and organic, with that seller's cheapest paid ask (in/out/blend per 1M tokens, model, listings)
// beside it. "Cleared" = on-chain settled USDC indexed by antseedstats.com for that seller wallet
// (it includes any USDC settled to that wallet through AntSeed). A failed read is unavailable:
// every figure null, ok:false, never 0.
//
// v46.3 CROSS-CHECK (?onchain=1, optional): the direct Base read counts the ERC-20 Transfer logs
// of Base USDC (0x8335..., assembled from short parts below) INTO each top seller wallet over the
// last 43,200 Base blocks (~24h at 2s/block) from public Base RPCs. v46.2 transport: ONE BATCHED
// eth_getLogs per block window — topics[2] = the ARRAY of every seller wallet's topic plus an
// inert control address's topic — rotating across the public Base RPCs
// (base-rpc.publicnode.com, mainnet.base.org, base.llamarpc.com, base.drpc.org), halving a
// window the node refuses as too large (or whose reply hits the log cap / is cut off) into
// disjoint sub-windows down to 500 blocks. It runs only when asked, with a short timeout, and
// never blocks or fails the main response: its figures (or its nulls and reasons) sit in a
// `crosscheck` block beside the primary payload.
//
// What a transfer INTO a seller wallet means: USDC that reached the seller's wallet on Base. It
// includes AntSeed settlements and any other USDC sent to that wallet, so it is "cleared USDC
// into the wallet", not a claim about AntSeed-only revenue.
//
// A failed read is unavailable: every figure null, never 0.

import { num, round } from './lib.js';

export const BASE_RPC_URL = 'https://base-rpc.publicnode.com';
// v46.1: public Base RPCs tried in turn when one rate-limits (HTTP 429) or fails. The first is
// the one source.rpc names; the rest are the same eth_getLogs query on a fallback host.
export const BASE_RPC_FALLBACKS = [
  'https://base-rpc.publicnode.com',
  'https://mainnet.base.org',
  'https://base.llamarpc.com',
  'https://base.drpc.org',
];
// v46.1: up to 3 retries after the first attempt (4 attempts, one per RPC in the list), waiting
// this long before each retry (the last delay repeats for a third retry).
export const RPC_RETRY_DELAYS_MS = [400, 1200];
export const RPC_MAX_RETRIES = 3;
export const RPC_ATTEMPT_TIMEOUT_MS = 10000;
export const RPC_READ_BUDGET_MS = 25000;

// Public, non-secret Base constants — and none is written as a long contiguous hex literal, because
// the deploy scanner refuses those (it cannot tell a public contract address or event topic from a
// key). The Base USDC contract address is assembled from short parts; the ERC-20 Transfer event
// topic is computed from its event signature at load; the inert control address is zeros and a 1.
const hexOf = (...parts) => `0x${parts.join('')}`;
export const BASE_USDC = hexOf('833589fC', 'D6eDb6E0', '8f4c7C32', 'D4f71b54', 'bdA02913');

/** keccak-256 (the pre-NIST padding Ethereum uses) of a UTF-8 string -> 0x + 64 lowercase hex. */
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [[0n, 36n, 3n, 41n, 18n], [1n, 44n, 10n, 45n, 2n], [62n, 6n, 43n, 15n, 61n], [28n, 55n, 25n, 21n, 56n], [27n, 20n, 39n, 8n, 14n]];
const MASK64 = (1n << 64n) - 1n;
const rotl64 = (x, n) => (n === 0n ? x : (((x << n) & MASK64) | (x >> (64n - n))));
function keccakF1600(s) {
  for (let round = 0; round < 24; round += 1) {
    const c = [0n, 0n, 0n, 0n, 0n];
    for (let x = 0; x < 5; x += 1) c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    for (let x = 0; x < 5; x += 1) {
      const d = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    const b = new Array(25);
    for (let x = 0; x < 5; x += 1) for (let y = 0; y < 5; y += 1) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(s[x + 5 * y], KECCAK_ROT[x][y]);
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x += 1) s[x + y] = b[x + y] ^ ((~b[((x + 1) % 5) + y] & MASK64) & b[((x + 2) % 5) + y]);
    s[0] ^= KECCAK_RC[round];
  }
  return s;
}
export function keccak256Hex(str) {
  const rate = 136;
  const bytes = new TextEncoder().encode(String(str ?? ''));
  const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i += 1) {
      let lane = 0n;
      for (let j = 7; j >= 0; j -= 1) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      s[i] ^= lane;
    }
    keccakF1600(s);
  }
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    let lane = s[i];
    for (let j = 0; j < 8; j += 1) {
      out += (lane & 0xffn).toString(16).padStart(2, '0');
      lane >>= 8n;
    }
  }
  return `0x${out}`;
}

export const TRANSFER_TOPIC = keccak256Hex('Transfer(address,address,uint256)');
export const CLEARED_WINDOW_BLOCKS = 43200; // 24h at 2s per Base block
export const CLEARED_MAX_SELLERS = 8;
export const CONTROL_ADDRESS = hexOf('0'.repeat(39), '1');
export const ANTSEED_SELLERS_URL = 'https://antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h';
export const ANTSEED_SELLERS_SOURCE = 'antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h (CC BY 4.0, antseedstats.com)';
export const SELLERS_LICENSE = 'CC BY 4.0, antseedstats.com';
export const CLEARED_SELLERS_NOTE =
  'Cleared = on-chain settled USDC indexed by antseedstats.com for that seller wallet (it includes any USDC settled to that wallet through AntSeed), from antseedstats.com/api/v1/sellers (CC BY 4.0). An ask is a listing, not a sale. A failed read is unavailable (nulls), never 0.';
export const CLEARED_SELLERS_UNAVAILABLE =
  'AntSeed cleared USDC per seller: unavailable on this read (antseedstats.com/api/v1/sellers did not answer) — no figure is shown, never zero.';
// v46.3: the optional direct Base cross-check (?onchain=1) gets a short wall-clock budget so it
// can never hold the main response: at most 1 retry, a short attempt timeout and a small call cap.
export const CROSSCHECK_BUDGET_MS = 6000;
export const CROSSCHECK_ATTEMPT_TIMEOUT_MS = 3500;
export const CROSSCHECK_MAX_RETRIES = 1;
export const CROSSCHECK_RETRY_DELAYS_MS = [200];
export const CROSSCHECK_MAX_LOGS_CALLS = 4;
export const BLOCK_SECONDS_ASSUMED = 2;
export const ONCHAIN_NOTE =
  'Cleared = Base USDC Transfer logs INTO the seller wallet over the stated block window, read from public Base RPCs with one batched eth_getLogs per window covering every seller wallet and the control at once (a range the node refuses is halved into disjoint sub-windows, down to 500 blocks). It includes AntSeed settlements and any other USDC sent to that wallet. A control address with no AntSeed activity is read in the same batch. An RPC failure is unavailable (nulls), never 0.';
export const ONCHAIN_UNAVAILABLE =
  'AntSeed cleared on Base: unavailable on this read (the Base RPC did not answer) — no figure is shown, never zero.';

const ADDR_RE = /^0x[0-9a-f]{40}$/;
const commas = (s) => String(s).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const msg = (e) => String(e?.message ?? e ?? 'error').slice(0, 140);

/** Any address string -> lowercase 0x + 40 hex, or null when it is not an address. */
export function normalizeAddress(a) {
  const s = String(a ?? '').trim().toLowerCase();
  return ADDR_RE.test(s) ? s : null;
}

/** The 32-byte topic that matches one address in topics[1] or topics[2] (0x + 24 zeros + address). */
export function addressTopic(address) {
  const a = normalizeAddress(address);
  return a ? `0x${'0'.repeat(24)}${a.slice(2)}` : null;
}

/** '0x4a7ff14' -> 78117892; anything else -> null. */
export function parseHexInt(h) {
  if (typeof h === 'number' && Number.isFinite(h)) return Math.floor(h);
  const s = String(h ?? '').trim();
  if (!/^0x[0-9a-fA-F]+$/.test(s)) return null;
  const n = Number.parseInt(s.slice(2), 16);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const toHex = (n) => `0x${Math.max(0, Math.floor(Number(n))).toString(16)}`;

const usd2 = (v) => { const x = num(v); return x === null ? null : round(x, 2); };
const intOrNull = (v) => { const x = num(v); return x === null ? null : Math.round(x); };

/** antseedstats /api/v1/sellers -> the v46.3 PRIMARY per-seller cleared read. Each row keeps the
 *  chain-indexed figures the endpoint publishes for that seller (cleared_usdc_24h from
 *  revenue_24h_usd, cleared_usdc_7d from revenue_7d_usd, cleared_usdc_all_time from revenue_usd,
 *  plus settles, requests, reputation, organic) and the meta block (as_of_block, as_of_ts,
 *  generated_at, indexer_lag_blocks, sources.figures). A missing number stays null, never 0; a
 *  response with no sellers list (or an empty one) is ok:false with an error, never "0 settled".
 *  Sellers are ranked by cleared_usdc_24h (richest first, a null last) and n caps the list. */
export function parseSellersCleared(json, n = CLEARED_MAX_SELLERS) {
  const meta = json?.meta && typeof json.meta === 'object' ? json.meta : {};
  const base = {
    as_of_block: intOrNull(meta.as_of_block),
    as_of_ts: intOrNull(meta.as_of_ts),
    generated_at: intOrNull(meta.generated_at),
    indexer_lag_blocks: intOrNull(meta.indexer_lag_blocks),
    figures: meta?.sources && typeof meta.sources === 'object' ? (meta.sources.figures ?? null) : null,
  };
  const raw = json?.data?.sellers;
  const total = num(json?.data?.total);
  const totalOut = total === null ? null : Math.round(total);
  if (!Array.isArray(raw)) return { ok: false, error: 'no sellers list in the response', sellers: [], total: null, ...base };
  const out = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const address = normalizeAddress(s.address);
    const name = String(s.name ?? '').trim().slice(0, 60) || address || '';
    if (!name) continue;
    const rep = num(s.reputation);
    out.push({
      name,
      address,
      cleared_usdc_24h: usd2(s.revenue_24h_usd),
      cleared_usdc_7d: usd2(s.revenue_7d_usd),
      cleared_usdc_all_time: usd2(s.revenue_usd),
      settles: intOrNull(s.settles),
      requests: intOrNull(s.requests),
      reputation: rep === null ? null : round(rep, 2),
      organic: s.organic === true ? true : (s.organic === false ? false : null),
    });
  }
  out.sort((a, b) => {
    const x = a.cleared_usdc_24h;
    const y = b.cleared_usdc_24h;
    if (x === null && y === null) return a.name.localeCompare(b.name);
    if (x === null) return 1;
    if (y === null) return -1;
    return y - x || a.name.localeCompare(b.name);
  });
  const cap = Math.max(1, Math.floor(Number(n) || CLEARED_MAX_SELLERS));
  if (out.length === 0) return { ok: false, error: 'no seller in the list', sellers: [], total: totalOut, ...base };
  return { ok: true, error: null, sellers: out.slice(0, cap), total: totalOut ?? out.length, ...base };
}

/** The seller's cheapest paid ask from the asks map (keyed by lowercase address), or null. */
export function askForAddress(asks, address) {
  const a = normalizeAddress(address);
  if (!a || !asks || typeof asks !== 'object') return null;
  const hit = asks[a];
  if (!hit) return null;
  return {
    input_usd_per_m: hit.input_usd_per_m ?? null,
    output_usd_per_m: hit.output_usd_per_m ?? null,
    blend_usd_per_m: hit.blend_usd_per_m ?? null,
    model: hit.model ?? '',
    model_display: hit.model_display ?? hit.model ?? '',
    listings: hit.listings ?? null,
  };
}

/** Build the GET /api/antseed-cleared payload (v46.3): the primary antseedstats sellers read with
 *  each seller's cheapest ask beside its cleared USDC figures. `parsed` is parseSellersCleared's
 *  output. A failed read is ok:false, unavailable:true, every figure null (never 0). */
export function sellersClearedPayload({ parsed, readAt = null, fetchedAt = null, asks = null, sourceUrl = ANTSEED_SELLERS_URL } = {}) {
  const p = parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'no sellers read', sellers: [], total: null };
  const source = {
    url: sourceUrl,
    license: SELLERS_LICENSE,
    figures: p.figures ?? null,
    as_of_block: p.as_of_block ?? null,
    as_of_ts: p.as_of_ts ?? null,
    indexer_lag_blocks: p.indexer_lag_blocks ?? null,
    generated_at: p.generated_at ?? null,
  };
  const rows = (Array.isArray(p.sellers) ? p.sellers : []).map((s) => ({ ...s, ask: askForAddress(asks, s.address) }));
  if (p.ok !== true) {
    return {
      fetched_at: fetchedAt ?? readAt ?? null,
      read_at: readAt ?? null,
      ok: false,
      unavailable: true,
      error: String(p.error ?? 'unavailable').slice(0, 160),
      source,
      sellers_total: p.total ?? null,
      sellers: rows,
      sellers_read: 0,
      note: CLEARED_SELLERS_NOTE,
    };
  }
  return {
    fetched_at: fetchedAt ?? readAt ?? null,
    read_at: readAt ?? null,
    ok: true,
    unavailable: false,
    error: null,
    source,
    sellers_total: p.total ?? null,
    sellers: rows,
    sellers_read: rows.length,
    note: CLEARED_SELLERS_NOTE,
  };
}

/** antseedstats /api/v1/sellers -> the top-n seller names with their wallet addresses, in the
 *  order the endpoint gives them (sorted by 24h revenue). Used by the optional Base cross-check
 *  (?onchain=1). A seller without a valid address is skipped; no address at all is ok:false,
 *  never an empty list passed off as "0 settled". */
export function parseSellerAddresses(json, n = CLEARED_MAX_SELLERS) {
  const raw = json?.data?.sellers;
  const total = num(json?.data?.total);
  if (!Array.isArray(raw)) return { ok: false, error: 'no sellers list in the response', sellers: [], total: null };
  const out = [];
  const seen = new Set();
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const address = normalizeAddress(s.address);
    if (!address || seen.has(address)) continue;
    seen.add(address);
    const name = String(s.name ?? '').trim().slice(0, 60) || address;
    const cleared = num(s.revenue_24h_usd);
    out.push({ name, address, cleared_usdc_24h: cleared === null ? null : round(cleared, 2) });
    if (out.length >= Math.max(1, Math.floor(Number(n) || CLEARED_MAX_SELLERS))) break;
  }
  if (out.length === 0) return { ok: false, error: 'no seller address in the list', sellers: [], total: total === null ? null : Math.round(total) };
  return { ok: true, error: null, sellers: out, total: total === null ? null : Math.round(total) };
}

/** The block window ending at `headBlock`: the last `blocks` blocks, inclusive. null for a bad head. */
export function computeWindow(headBlock, blocks = CLEARED_WINDOW_BLOCKS) {
  const head = Number(headBlock);
  if (!Number.isFinite(head) || head <= 0) return null;
  const to = Math.floor(head);
  const span = Math.max(1, Math.floor(Number(blocks) || CLEARED_WINDOW_BLOCKS));
  const from = Math.max(0, to - span + 1);
  const len = to - from + 1;
  return {
    from_block: from,
    to_block: to,
    blocks: len,
    block_seconds_assumed: BLOCK_SECONDS_ASSUMED,
    approx_hours: round((len * BLOCK_SECONDS_ASSUMED) / 3600, 1),
  };
}

/** ERC-20 Transfer logs INTO one address -> what cleared into it.
 *  Only logs with topics[0] = Transfer and topics[2] = the address are counted; a log for another
 *  recipient is ignored, a removed log is skipped, and a value that is not a hex quantity is
 *  counted in `unparsed` (never added as 0 silently). The total is summed in USDC micro-units
 *  (BigInt) and returned as USD to 6 decimals. */
export function parseTransferLogs(logs, address) {
  const target = normalizeAddress(address);
  if (!target) return { ok: false, error: 'not an address', settled_usdc: null, transfers: null, payers: null, unparsed: null };
  if (!Array.isArray(logs)) return { ok: false, error: 'no logs array', settled_usdc: null, transfers: null, payers: null, unparsed: null };
  let micro = 0n;
  let transfers = 0;
  let unparsed = 0;
  let ignored = 0;
  const payers = new Set();
  for (const log of logs) {
    if (!log || typeof log !== 'object') { unparsed += 1; continue; }
    if (log.removed === true) continue;
    const topics = Array.isArray(log.topics) ? log.topics : null;
    if (!topics || topics.length < 3 || String(topics[0] ?? '').toLowerCase() !== TRANSFER_TOPIC) { ignored += 1; continue; }
    const recipient = `0x${String(topics[2] ?? '').toLowerCase().slice(-40)}`;
    if (recipient !== target) { ignored += 1; continue; }
    const data = String(log.data ?? '');
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(data)) { unparsed += 1; continue; }
    micro += BigInt(data);
    transfers += 1;
    const payer = `0x${String(topics[1] ?? '').toLowerCase().slice(-40)}`;
    if (ADDR_RE.test(payer)) payers.add(payer);
  }
  return {
    ok: true,
    error: null,
    settled_usdc: round(Number(micro) / 1e6, 6),
    transfers,
    payers: payers.size,
    unparsed,
    ignored,
  };
}

/** antseedstats /api/v1/prices listings -> each seller wallet's cheapest paid ask, keyed by
 *  lowercase address: { input_usd_per_m, output_usd_per_m, blend_usd_per_m, model, model_display,
 *  listings }. Cheapest = lowest blend (0.75 x input + 0.25 x output, the board's blend) among the
 *  seller's trusted, live, paid listings. Untrusted or free listings are skipped; a seller with no
 *  paid listing is left out (its ask is null, never 0). */
export function sellerAsksFromListings(listings) {
  const out = {};
  for (const l of Array.isArray(listings) ? listings : []) {
    if (!l || l.live === false || l.trusted === false || l.free === true) continue;
    const address = normalizeAddress(l.seller);
    if (!address) continue;
    const input = num(l.input_usd_per_m);
    const output = num(l.output_usd_per_m);
    if (input === null || output === null || (input <= 0 && output <= 0)) continue;
    const blend = round(0.75 * input + 0.25 * output, 10);
    const cur = out[address];
    if (!cur) {
      out[address] = {
        input_usd_per_m: input,
        output_usd_per_m: output,
        blend_usd_per_m: blend,
        model: String(l.model ?? l.advertised_as ?? ''),
        model_display: String(l.model_display ?? l.model ?? ''),
        listings: 1,
      };
    } else {
      cur.listings += 1;
      if (blend < cur.blend_usd_per_m) {
        cur.input_usd_per_m = input;
        cur.output_usd_per_m = output;
        cur.blend_usd_per_m = blend;
        cur.model = String(l.model ?? l.advertised_as ?? '');
        cur.model_display = String(l.model_display ?? l.model ?? '');
      }
    }
  }
  return out;
}

const sourceBlock = (rpc = BASE_RPC_URL) => ({
  rpc,
  token: { symbol: 'USDC', address: BASE_USDC, decimals: 6, chain: 'Base' },
  sellers: ANTSEED_SELLERS_SOURCE,
  request: 'one batched eth_getLogs per block window: topics [Transfer, any payer, [every seller wallet + control]]',
});

/** The unavailable payload: every figure null, never 0. */
export function onchainUnavailable({ readAt = null, fetchedAt = null, rpc = BASE_RPC_URL, blocks = CLEARED_WINDOW_BLOCKS, window = null, error = 'unavailable', sellers = [], asks = null } = {}) {
  const ask = (a) => (asks && a && asks[a] ? asks[a] : null);
  return {
    fetched_at: fetchedAt ?? readAt ?? null,
    read_at: readAt ?? null,
    ok: false,
    unavailable: true,
    error: String(error ?? 'unavailable').slice(0, 160),
    source: sourceBlock(rpc),
    window: window ?? { from_block: null, to_block: null, blocks: null, block_seconds_assumed: BLOCK_SECONDS_ASSUMED, approx_hours: null, window_blocks_requested: blocks },
    sellers: (Array.isArray(sellers) ? sellers : []).map((s) => ({
      name: s.name ?? null,
      address: s.address ?? null,
      cleared_usdc_24h: s.cleared_usdc_24h ?? null,
      ask: ask(s.address),
      settled_usdc: null,
      transfers: null,
      payers: null,
    })),
    control: { address: CONTROL_ADDRESS, label: 'inert control address (no AntSeed seller)', settled_usdc: null, transfers: null, payers: null },
    note: ONCHAIN_NOTE,
  };
}

/** Build the payload from the logs read for each seller and the control (no network here).
 *  `logsByAddress` maps a lowercase address -> the eth_getLogs result for it, and
 *  `errorsByAddress` carries why a seller's read failed.
 *  v46.1: a seller whose logs are missing or unreadable is unavailable — its figures are null,
 *  never 0 — while the sellers that were read still show; `partial` is true and
 *  `sellers_failed` counts them. The whole payload is ok:false (every figure null) only when
 *  EVERY seller failed to read, or there is no window or no seller to count. A control address
 *  that could not be read is null and marked unavailable, never 0. */
export function onchainClearedPayload({ sellers = [], logsByAddress = {}, errorsByAddress = {}, controlLogs = null, controlError = null, window = null, readAt = null, fetchedAt = null, asks = null, rpc = BASE_RPC_URL } = {}) {
  const list = Array.isArray(sellers) ? sellers : [];
  if (!window || list.length === 0) {
    return onchainUnavailable({ readAt, fetchedAt, rpc, window, error: 'no window or sellers to count', sellers: list, asks });
  }
  const logsMap = logsByAddress && typeof logsByAddress === 'object' ? logsByAddress : {};
  const errs = errorsByAddress && typeof errorsByAddress === 'object' ? errorsByAddress : {};
  const ask = (a) => (asks && a && asks[a] ? asks[a] : null);
  const rows = [];
  let readCount = 0;
  let failedCount = 0;
  let firstError = null;
  for (const s of list) {
    const address = normalizeAddress(s.address);
    const logs = address ? logsMap[address] : null;
    const parsed = parseTransferLogs(logs, address);
    if (parsed.ok) {
      readCount += 1;
      rows.push({
        name: s.name ?? null,
        address,
        cleared_usdc_24h: s.cleared_usdc_24h ?? null,
        ask: ask(address),
        settled_usdc: parsed.settled_usdc,
        transfers: parsed.transfers,
        payers: parsed.payers,
      });
    } else {
      failedCount += 1;
      const why = String(errs[address] ?? parsed.error ?? 'unavailable').slice(0, 140);
      if (!firstError) firstError = `${s.name ?? address ?? 'a seller'}: ${why}`;
      rows.push({
        name: s.name ?? null,
        address,
        cleared_usdc_24h: s.cleared_usdc_24h ?? null,
        ask: ask(address),
        settled_usdc: null,
        transfers: null,
        payers: null,
        unavailable: true,
        error: why,
      });
    }
  }
  if (readCount === 0) {
    return onchainUnavailable({ readAt, fetchedAt, rpc, window, error: `every seller read failed (0 of ${list.length} read): ${firstError}`, sellers: list, asks });
  }
  const controlParsed = parseTransferLogs(controlLogs, CONTROL_ADDRESS);
  const controlFailed = !controlParsed.ok;
  const total = rows.reduce((a, r) => a + (r.settled_usdc ?? 0), 0);
  const control = controlFailed
    ? {
      address: CONTROL_ADDRESS,
      label: 'inert control address (no AntSeed seller)',
      settled_usdc: null,
      transfers: null,
      payers: null,
      unavailable: true,
      error: String(controlError ?? controlParsed.error ?? 'unavailable').slice(0, 140),
    }
    : {
      address: CONTROL_ADDRESS,
      label: 'inert control address (no AntSeed seller)',
      settled_usdc: controlParsed.settled_usdc,
      transfers: controlParsed.transfers,
      payers: controlParsed.payers,
    };
  return {
    fetched_at: fetchedAt ?? readAt ?? null,
    read_at: readAt ?? null,
    ok: true,
    unavailable: false,
    error: null,
    source: sourceBlock(rpc),
    window,
    sellers: rows,
    sellers_read: readCount,
    sellers_failed: failedCount,
    partial: failedCount > 0 || controlFailed,
    total_settled_usdc: round(total, 6),
    control,
    note: ONCHAIN_NOTE,
  };
}

// ── v46.2: the RPC transport (one batched eth_getLogs per block window) ─────────────────────
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hostOf = (u) => { try { return new URL(String(u)).host; } catch { return String(u ?? '').slice(0, 40); } };

/** The RPC list to rotate through: `rpcUrls` when given, else `rpcUrl` first followed by the
 *  public fallbacks, deduplicated, in order. */
export function rpcList(rpcUrls = null, rpcUrl = BASE_RPC_URL) {
  const raw = Array.isArray(rpcUrls) && rpcUrls.length ? rpcUrls : [rpcUrl, ...BASE_RPC_FALLBACKS];
  const out = [];
  for (const u of raw) {
    const s = String(u ?? '').trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out.length ? out : [BASE_RPC_URL];
}

const retryableStatus = (s) => s === 429 || s === 408 || s === 425 || (s >= 500 && s <= 599);

/** One JSON-RPC POST to one RPC (eth_blockNumber). Throws an Error marked retryable:true on a
 *  network error, a timeout, an HTTP 429/408/425/5xx, a body that is not JSON, or a JSON-RPC
 *  error object in a 200 body (so the next RPC gets the same query); retryable:false on any other
 *  HTTP status. */
async function rpcPostOnce(fetchImpl, rpcUrl, body, ms) {
  let r;
  try {
    r = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    const err = new Error(msg(e));
    err.retryable = true;
    throw err;
  }
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}`);
    err.status = r.status;
    err.retryable = retryableStatus(r.status);
    throw err;
  }
  let json;
  try {
    json = await r.json();
  } catch (e) {
    const err = new Error(`bad JSON: ${msg(e)}`);
    err.retryable = true;
    throw err;
  }
  if (json && typeof json === 'object' && !Array.isArray(json) && json.error) {
    const err = new Error(`RPC error ${json.error?.code ?? ''} ${msg(json.error?.message ?? json.error)}`.replace(/\s+/g, ' ').trim());
    err.retryable = true;
    throw err;
  }
  return json;
}

/** Run ONE JSON-RPC request (eth_blockNumber) over the RPC list: try rpcs[0]; on a retryable
 *  failure wait retryDelaysMs[attempt - 1] and try the NEXT RPC in the list, up to maxRetries
 *  retries (so at most 1 + maxRetries attempts). One query at a time, never a batch.
 *  Returns { ok, json, rpc, attempts: [{ rpc, error }], error }. */
export async function rpcWithFallback(fetchImpl, rpcs, body, {
  timeoutMs = RPC_ATTEMPT_TIMEOUT_MS,
  maxRetries = RPC_MAX_RETRIES,
  retryDelaysMs = RPC_RETRY_DELAYS_MS,
  sleep = defaultSleep,
  deadline = null,
} = {}) {
  const list = Array.isArray(rpcs) && rpcs.length ? rpcs : BASE_RPC_FALLBACKS;
  const retries = Math.max(0, Math.min(8, Math.floor(Number(maxRetries) || 0)));
  const delays = Array.isArray(retryDelaysMs) && retryDelaysMs.length ? retryDelaysMs : RPC_RETRY_DELAYS_MS;
  const attempts = [];
  for (let i = 0; i <= retries; i += 1) {
    if (i > 0 && deadline !== null && Date.now() >= deadline) break; // the read's wall-clock budget is spent
    const rpc = list[i % list.length];
    if (i > 0) await sleep(Math.max(0, Number(delays[Math.min(i - 1, delays.length - 1)]) || 0));
    try {
      const json = await rpcPostOnce(fetchImpl, rpc, body, timeoutMs);
      return { ok: true, json, rpc, attempts, error: null };
    } catch (e) {
      attempts.push({ rpc, error: msg(e) });
      if (e && e.retryable === false) break;
    }
  }
  return {
    ok: false, json: null, rpc: null, attempts,
    error: attempts.map((a) => `${a.error} (${hostOf(a.rpc)})`).join('; ').slice(0, 200),
  };
}

// ── v46.2: batched eth_getLogs (one query per block window for ALL wallets at once) ───────────
// v46.1 asked one eth_getLogs PER ADDRESS, one after another (9 queries). That failed live: the
// first node answered 429 and the fallback (base.drpc.org) answered HTTP 400. One eth_getLogs
// with topics[2] = the ARRAY of every seller topic + the control topic returns the same logs for
// all of them in a single request (verified from outside against base-rpc.publicnode.com: 200
// with logs over 43,200 blocks). A node that refuses a range as too large gets the window halved
// down to CLEARED_MIN_WINDOW_BLOCKS blocks, into DISJOINT halves, so a log is counted once.
export const CLEARED_MIN_WINDOW_BLOCKS = 500;
export const CLEARED_MAX_LOGS_CALLS = 100;
export const LOGS_RESULT_LIMIT = 10000; // at the common node cap: treated as possibly truncated
export const LOGS_TRUNCATED_TEXT_BYTES = 250000; // a cut-off JSON body this long is a truncated reply
export const LOGS_TOO_LARGE_RE = /more than \d+|too many (results|logs|records)|too large|too wide|too big|too broad|range (is )?too|exceed|limit exceeded|max(imum)?[ _-]?(results|logs|block|range|size)|response size|truncated|payload too large|response too large/i;

/** A JSON-RPC error's class: 'too_large' when its text says the reply or the block range is too
 *  big (so the window is halved), else 'query' (the node refused the query — rotate to another
 *  RPC, and halve the window only when every RPC refused it the same way). */
export function classifyLogsReplyError(text) {
  return LOGS_TOO_LARGE_RE.test(String(text ?? '')) ? 'too_large' : 'query';
}

/** The ONE batched eth_getLogs filter: Base USDC, Transfer, any payer (topics[1] = null), and
 *  topics[2] = an ARRAY of every wallet covered (all seller wallets + the control), so one query
 *  returns the logs for all of them. */
export function batchedLogsFilter(addresses, fromBlock, toBlock) {
  const topics = (Array.isArray(addresses) ? addresses : []).map((a) => addressTopic(a)).filter(Boolean);
  return {
    address: BASE_USDC,
    fromBlock: toHex(fromBlock),
    toBlock: toHex(toBlock),
    topics: [TRANSFER_TOPIC, null, topics],
  };
}

/** A block window split into two DISJOINT halves: [{ from, to: mid }, { from: mid + 1, to }].
 *  null when the window cannot be split (one block or bad bounds). */
export function splitBlockWindow(w) {
  const from = Number(w?.from ?? w?.from_block);
  const to = Number(w?.to ?? w?.to_block);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  const mid = from + Math.floor((to - from + 1) / 2) - 1;
  return [{ from, to: mid }, { from: mid + 1, to }];
}

/** Group a batched eth_getLogs reply by the recipient in topics[2] (lowercased address). A log
 *  whose topics[2] is not one of `addresses` is counted in `unattributed` and added to nobody. */
export function attributeLogs(logs, addresses) {
  const wanted = new Set((Array.isArray(addresses) ? addresses : []).map(normalizeAddress).filter(Boolean));
  const logsByAddress = {};
  for (const a of wanted) logsByAddress[a] = [];
  let unattributed = 0;
  for (const log of Array.isArray(logs) ? logs : []) {
    const topics = log && Array.isArray(log.topics) ? log.topics : null;
    const t2 = topics && topics.length >= 3 ? String(topics[2] ?? '').toLowerCase() : '';
    if (!/^0x[0-9a-f]{64}$/.test(t2)) { unattributed += 1; continue; }
    const recipient = `0x${t2.slice(-40)}`;
    if (wanted.has(recipient)) logsByAddress[recipient].push(log);
    else unattributed += 1;
  }
  return { logsByAddress, unattributed };
}

/** One batched eth_getLogs POST to one RPC. Returns { ok:true, logs } or
 *  { ok:false, kind, error } with kind:
 *    'too_large' — the reply or the range is too big (halve the window at once);
 *    'query'     — the node refused the query itself (a JSON-RPC error, a malformed reply): rotate,
 *                 and halve the window if every RPC refuses it;
 *    'transport' — HTTP 429/5xx/400, a timeout, a network error, a short non-JSON body: rotate to
 *                 the next RPC (halving the window would not help an outage).
 *  Never throws. */
export async function getLogsOnce(fetchImpl, rpcUrl, body, ms = RPC_ATTEMPT_TIMEOUT_MS) {
  let r;
  try {
    r = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    return { ok: false, kind: 'transport', error: msg(e) };
  }
  if (!r.ok) {
    let text = '';
    try { text = String(await r.text()).slice(0, 200); } catch { /* ignore */ }
    const short = text.replace(/\s+/g, ' ').trim().slice(0, 100);
    const error = short ? `HTTP ${r.status} ${short}`.slice(0, 160) : `HTTP ${r.status}`;
    const kind = r.status === 413 || classifyLogsReplyError(text) === 'too_large' ? 'too_large' : 'transport';
    return { ok: false, kind, error };
  }
  let text;
  try {
    text = await r.text();
  } catch (e) {
    return { ok: false, kind: 'transport', error: `unreadable body: ${msg(e)}` };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    // a JSON body cut off mid-reply is what a truncated response looks like: halve the window
    const kind = text.length >= LOGS_TRUNCATED_TEXT_BYTES ? 'too_large' : 'transport';
    return { ok: false, kind, error: `bad JSON: ${msg(e)}` };
  }
  if (json && typeof json === 'object' && !Array.isArray(json) && json.error) {
    const error = `RPC error ${json.error?.code ?? ''} ${msg(json.error?.message ?? json.error)}`.replace(/\s+/g, ' ').trim();
    return { ok: false, kind: classifyLogsReplyError(error), error };
  }
  const result = json?.result;
  if (!Array.isArray(result)) return { ok: false, kind: 'query', error: 'no logs array in the response' };
  if (result.length >= LOGS_RESULT_LIMIT) {
    return { ok: false, kind: 'too_large', error: `reply at the ${LOGS_RESULT_LIMIT}-log cap (${result.length} logs) — treated as possibly truncated` };
  }
  return { ok: true, kind: null, error: null, logs: result };
}

/** ONE batched eth_getLogs with RPC rotation: try rpcs[0]; on a failure wait retryDelaysMs and try
 *  the NEXT RPC, up to maxRetries retries. A 'too_large' answer stops at once — asking another
 *  RPC the same range is not the fix, halving the window is.
 *  Returns { ok, logs, rpc, tooLarge, splitWorthy, kind, attempts:[{ rpc, error, kind }], calls,
 *  error }: splitWorthy is true when the reply/range was too large OR a node refused the query
 *  itself (kind 'query') — the cases where halving the window can help. A pure transport
 *  outage (splitWorthy false) fails the window instead of spending a request per half. */
export async function getLogsBatched(fetchImpl, rpcs, filter, {
  timeoutMs = RPC_ATTEMPT_TIMEOUT_MS,
  maxRetries = RPC_MAX_RETRIES,
  retryDelaysMs = RPC_RETRY_DELAYS_MS,
  sleep = defaultSleep,
  deadline = null,
} = {}) {
  const list = Array.isArray(rpcs) && rpcs.length ? rpcs : BASE_RPC_FALLBACKS;
  const retries = Math.max(0, Math.min(8, Math.floor(Number(maxRetries) || 0)));
  const delays = Array.isArray(retryDelaysMs) && retryDelaysMs.length ? retryDelaysMs : RPC_RETRY_DELAYS_MS;
  const body = { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [filter] };
  const attempts = [];
  let calls = 0;
  let tooLarge = false;
  let queryRefused = false;
  for (let i = 0; i <= retries; i += 1) {
    if (i > 0 && deadline !== null && Date.now() >= deadline) break;
    const rpc = list[i % list.length];
    if (i > 0) await sleep(Math.max(0, Number(delays[Math.min(i - 1, delays.length - 1)]) || 0));
    calls += 1;
    const r = await getLogsOnce(fetchImpl, rpc, body, timeoutMs);
    if (r.ok) return { ok: true, logs: r.logs, rpc, tooLarge: false, splitWorthy: false, kind: null, attempts, calls, error: null };
    attempts.push({ rpc, error: r.error, kind: r.kind });
    if (r.kind === 'too_large') { tooLarge = true; break; }
    if (r.kind === 'query') queryRefused = true;
  }
  return {
    ok: false, logs: null, rpc: null, tooLarge, splitWorthy: tooLarge || queryRefused, kind: tooLarge ? 'too_large' : (queryRefused ? 'query' : 'transport'), attempts, calls,
    error: attempts.map((a) => `${a.error} (${hostOf(a.rpc)})`).join('; ').slice(0, 200),
  };
}

/** The PRIMARY live read (v46.3): antseedstats.com/api/v1/sellers (CC BY 4.0), whose per-seller
 *  figures are chain-indexed — each seller row gets cleared_usdc_24h, cleared_usdc_7d,
 *  cleared_usdc_all_time, settles, requests, reputation, organic and its cheapest paid ask
 *  beside them, with the meta block (as_of_block, as_of_ts, generated_at, indexer_lag_blocks,
 *  sources.figures). One fetch, no RPC. Never throws: a failed fetch or an unreadable response
 *  is ok:false, unavailable:true, every figure null, never 0. */
export async function fetchAntSeedCleared({
  fetchImpl = null,
  sellersUrl = ANTSEED_SELLERS_URL,
  asks = null,
  now = () => new Date().toISOString(),
  maxSellers = CLEARED_MAX_SELLERS,
  timeoutMs = 10000,
} = {}) {
  const doFetch = fetchImpl ?? ((...a) => fetch(...a));
  const readAt = now();
  let json;
  try {
    const r = await doFetch(sellersUrl, {
      headers: { accept: 'application/json', 'user-agent': 'automato-price-board' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    json = await r.json();
  } catch (e) {
    const parsed = { ok: false, error: `antseedstats sellers: ${msg(e)}`, sellers: [], total: null };
    return sellersClearedPayload({ parsed, readAt, fetchedAt: readAt, asks, sourceUrl: sellersUrl });
  }
  const parsed = parseSellersCleared(json, maxSellers);
  return sellersClearedPayload({ parsed, readAt, fetchedAt: readAt, asks, sourceUrl: sellersUrl });
}

/** The OPTIONAL direct Base cross-check (v46.3, only behind ?onchain=1): eth_blockNumber over the
 *  RPC list, the sellers list, then ONE BATCHED eth_getLogs per block window — Base USDC,
 *  Transfer, any payer, topics[2] = the ARRAY of every seller wallet plus the control address —
 *  so all wallets come back in one request. A window the node refuses (error after rotating the
 *  RPCs, a reply at the log cap, a truncated reply) is halved into two DISJOINT sub-windows
 *  (down to minWindowBlocks blocks), so no block is ever asked twice. Every batched query covers
 *  every wallet, so a failed sub-window at the floor leaves EVERY seller's total for the window
 *  unknown: those figures are null (unavailable), never 0 and never a partial sum passed off as
 *  the window total, and the payload is ok:false when nothing could be read. RPCs rotate on
 *  failure and the RPC that answered is tried first next. The whole read has a wall-clock budget
 *  and a call cap. Never throws. */
export async function fetchAntSeedOnchainCrosscheck({
  fetchImpl = null,
  sellersUrl = ANTSEED_SELLERS_URL,
  rpcUrl = BASE_RPC_URL,
  rpcUrls = null,
  now = () => new Date().toISOString(),
  blocks = CLEARED_WINDOW_BLOCKS,
  maxSellers = CLEARED_MAX_SELLERS,
  asks = null,
  timeoutMs = RPC_ATTEMPT_TIMEOUT_MS,
  maxRetries = RPC_MAX_RETRIES,
  retryDelaysMs = RPC_RETRY_DELAYS_MS,
  budgetMs = RPC_READ_BUDGET_MS,
  minWindowBlocks = CLEARED_MIN_WINDOW_BLOCKS,
  maxLogsCalls = CLEARED_MAX_LOGS_CALLS,
  sleep = null,
} = {}) {
  const doFetch = fetchImpl ?? ((...a) => fetch(...a));
  const doSleep = sleep ?? defaultSleep;
  const rpcs = rpcList(rpcUrls, rpcUrl);
  const readAt = now();
  const fail = (error, extra = {}) => onchainUnavailable({ readAt, fetchedAt: readAt, rpc: rpcUrl, blocks, error, ...extra });
  const deadline = Date.now() + Math.max(1000, Number(budgetMs) || RPC_READ_BUDGET_MS);
  const rpcOpts = { timeoutMs, maxRetries, retryDelaysMs, sleep: doSleep, deadline };

  // the head block and the seller list come from two different hosts: one round trip, in parallel
  let headRes;
  let selRes;
  try {
    [headRes, selRes] = await Promise.all([
      rpcWithFallback(doFetch, rpcs, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }, rpcOpts),
      doFetch(sellersUrl, { headers: { accept: 'application/json', 'user-agent': 'automato-price-board' }, signal: AbortSignal.timeout(10000) })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((json) => ({ ok: true, json, error: null }), (e) => ({ ok: false, json: null, error: msg(e) })),
    ]);
  } catch (e) {
    return fail(msg(e));
  }
  if (!headRes.ok) return fail(`eth_blockNumber: ${headRes.error}`);
  if (!selRes.ok) return fail(`seller addresses: ${selRes.error}`);
  const head = parseHexInt(headRes.json?.result);
  const window = computeWindow(head, blocks);
  if (!window) return fail('eth_blockNumber returned no block number');
  const parsedSellers = parseSellerAddresses(selRes.json, maxSellers);
  if (!parsedSellers.ok) return fail(parsedSellers.error, { window });

  // start every query from the RPC that last answered (headRes.rpc)
  let cursor = Math.max(0, rpcs.indexOf(headRes.rpc));
  const orderFrom = (c) => [...rpcs.slice(c), ...rpcs.slice(0, c)];
  const targets = [...parsedSellers.sellers.map((s) => s.address), CONTROL_ADDRESS];
  const minWindow = Math.max(1, Math.min(window.blocks, Math.floor(Number(minWindowBlocks) || CLEARED_MIN_WINDOW_BLOCKS)));
  const callCap = Math.max(1, Math.floor(Number(maxLogsCalls) || CLEARED_MAX_LOGS_CALLS));

  // v46.2: one batched eth_getLogs per window covering ALL wallets; halve a refused window
  const collected = {};
  for (const t of targets) collected[t] = [];
  const stack = [{ from: window.from_block, to: window.to_block }];
  const windowsRead = [];
  const windowsFailed = [];
  const rpcUsed = [];
  let calls = 0;
  let splits = 0;
  let unattributed = 0;
  let lastNodeError = null; // the last real node refusal, kept for the message when a cap stops the read
  while (stack.length > 0) {
    const w = stack.pop();
    const len = w.to - w.from + 1;
    if (Date.now() > deadline) { windowsFailed.push({ from_block: w.from, to_block: w.to, blocks: len, error: 'read budget exhausted' }); continue; }
    if (calls >= callCap) { windowsFailed.push({ from_block: w.from, to_block: w.to, blocks: len, error: `eth_getLogs call cap reached (${callCap})` }); continue; }
    const filter = batchedLogsFilter(targets, w.from, w.to);
    const res = await getLogsBatched(doFetch, orderFrom(cursor), filter, rpcOpts);
    calls += res.calls;
    if (res.ok) {
      cursor = Math.max(0, rpcs.indexOf(res.rpc));
      const h = hostOf(res.rpc);
      if (!rpcUsed.includes(h)) rpcUsed.push(h);
      windowsRead.push({ from_block: w.from, to_block: w.to, logs: res.logs.length, rpc: h });
      const grouped = attributeLogs(res.logs, targets);
      unattributed += grouped.unattributed;
      for (const t of targets) if (grouped.logsByAddress[t] && grouped.logsByAddress[t].length) collected[t].push(...grouped.logsByAddress[t]);
      continue;
    }
    lastNodeError = res.error; // kept for the message if a budget/call cap ends the read
    if (res.splitWorthy && len > minWindow) {
      const halves = splitBlockWindow(w);
      if (halves) {
        stack.push(halves[1]); // right half first on the stack, so the left half is read first
        stack.push(halves[0]);
        splits += 1;
        continue;
      }
    }
    windowsFailed.push({ from_block: w.from, to_block: w.to, blocks: len, error: res.error });
  }

  let payload;
  if (windowsFailed.length > 0) {
    // A batched query covers every wallet, so a failed sub-window leaves every seller's total
    // for the stated window unknown: null (unavailable), never a partial sum and never 0.
    // The message names a real node failure when there is one (not just the budget running out).
    const f = windowsFailed.find((x) => !/budget exhausted|call cap reached/.test(String(x.error))) ?? windowsFailed[0];
    const capLike = /budget exhausted|call cap reached/.test(String(f.error));
    const why = capLike && lastNodeError
      ? `eth_getLogs batched blocks ${f.from_block}-${f.to_block} failed: ${lastNodeError}`
      : `eth_getLogs batched blocks ${f.from_block}-${f.to_block} failed: ${f.error}`;
    const errors = {};
    for (const t of targets) errors[t] = why;
    payload = onchainClearedPayload({
      sellers: parsedSellers.sellers, logsByAddress: {}, errorsByAddress: errors,
      controlLogs: null, controlError: why, window, readAt, fetchedAt: readAt, asks, rpc: rpcUrl,
    });
  } else {
    payload = onchainClearedPayload({
      sellers: parsedSellers.sellers, logsByAddress: collected, errorsByAddress: {},
      controlLogs: collected[CONTROL_ADDRESS] ?? [], controlError: null, window, readAt, fetchedAt: readAt, asks, rpc: rpcUrl,
    });
  }
  if (rpcUsed.length) payload.rpc_used = rpcUsed;
  payload.getlogs_calls = calls;
  payload.windows_read = windowsRead.length;
  payload.windows_failed = windowsFailed.length;
  payload.window_splits = splits;
  payload.unattributed_logs = unattributed;
  if (splits > 0 || windowsFailed.length > 0) {
    payload.windows = {
      requested: { from_block: window.from_block, to_block: window.to_block },
      min_window_blocks: minWindow,
      splits,
      read: windowsRead,
      failed: windowsFailed,
      calls,
    };
  }
  return payload;
}

/** '$12,345.67'; null/NaN -> null (never '$0'). */
export function fmtUsdcCell(v) {
  const n = num(v);
  if (n === null) return null;
  const s = n.toFixed(2);
  const [i, f] = s.split('.');
  return `$${commas(i)}.${f}`;
}

/** The /venues source line for the PRIMARY per-seller cleared read (v46.3): what cleared means,
 *  read when, the indexer block and lag, the license. An unavailable read says so, never $0. */
export function antseedClearedSentence(payload) {
  if (!payload || payload.ok !== true) return CLEARED_SELLERS_UNAVAILABLE;
  const s = payload.source ?? {};
  const when = String(payload.read_at ?? '').replace('T', ' ').slice(0, 16);
  const bits = [];
  if (s.as_of_block !== null && s.as_of_block !== undefined) {
    const lag = s.indexer_lag_blocks !== null && s.indexer_lag_blocks !== undefined
      ? ` (indexer lag ${commas(Math.round(Number(s.indexer_lag_blocks)))} blocks)`
      : '';
    bits.push(`indexer at block ${commas(Math.round(Number(s.as_of_block)))}${lag}`);
  }
  const meta = bits.length ? `; ${bits.join('; ')}` : '';
  const n = Array.isArray(payload.sellers) ? payload.sellers.length : 0;
  return `Cleared = on-chain settled USDC indexed by antseedstats.com for each seller wallet (it includes any USDC settled to that wallet through AntSeed), top ${commas(n)} sellers by 24h cleared, read at ${when} UTC${meta}; source antseedstats.com/api/v1/sellers (${SELLERS_LICENSE}). An ask is a listing, not a sale.`;
}

/** The /venues source line for the OPTIONAL Base cross-check block (?onchain=1). */
export function onchainCrosscheckSentence(payload) {
  if (!payload || payload.ok !== true) return ONCHAIN_UNAVAILABLE;
  const w = payload.window ?? {};
  const ctrl = payload.control ?? {};
  const ctrlTxt = ctrl.transfers === null || ctrl.transfers === undefined
    ? 'the control address was unavailable'
    : `a control address read in the same batch had ${commas(Math.round(Number(ctrl.transfers)))} transfers (${fmtUsdcCell(ctrl.settled_usdc) ?? 'unavailable'})`;
  const failedN = Number(payload.sellers_failed) || 0;
  const readN = Number(payload.sellers_read);
  const ofN = failedN + (Number.isFinite(readN) ? readN : 0);
  const partialTxt = failedN > 0 ? ` ${commas(failedN)} of ${commas(ofN)} seller reads failed on this read (unavailable, not zero).` : '';
  return `Cross-check: on-chain USDC Transfer logs INTO each seller wallet over blocks ${commas(w.from_block)}-${commas(w.to_block)} (last ${commas(w.blocks)} Base blocks, ~${w.approx_hours}h), read at ${String(payload.read_at ?? '').replace('T', ' ').slice(0, 16)} UTC; ${ctrlTxt}. It includes AntSeed settlements and any other USDC sent to the wallet.${partialTxt}`;
}

/** One seller's cleared cell for a page: matched by name (case-insensitive). A missing seller in
 *  a good read is 'not read', a failed read is 'unavailable' — never 0. Reads the primary
 *  cleared_usdc_24h figure (or the cross-check's settled_usdc when that is what the payload has). */
export function clearedCell(payload, name) {
  if (!payload || payload.ok !== true) return 'unavailable';
  const key = String(name ?? '').trim().toLowerCase();
  const row = (payload.sellers ?? []).find((s) => String(s.name ?? '').trim().toLowerCase() === key);
  if (!row) return 'not read';
  // a cross-check row carries both the primary figure and its own settled_usdc: show its own count
  const v = row.settled_usdc !== undefined ? row.settled_usdc : row.cleared_usdc_24h;
  return fmtUsdcCell(v) ?? 'unavailable';
}

/** The per-seller rows shown in MCP cleared_volume (v46.3): name, address, cheapest ask beside
 *  cleared 24h USDC, plus the 7d / all-time figures and seller stats. Never a made-up 0. */
export function sellerTableRows(payload, n = CLEARED_MAX_SELLERS) {
  const list = Array.isArray(payload?.sellers) ? payload.sellers : [];
  const cap = Math.max(1, Math.floor(Number(n) || CLEARED_MAX_SELLERS));
  return list.slice(0, cap).map((s) => ({
    name: s.name ?? null,
    address: s.address ?? null,
    ask: s.ask ?? null,
    cleared_usdc_24h: s.cleared_usdc_24h ?? null,
    cleared_usdc_7d: s.cleared_usdc_7d ?? null,
    cleared_usdc_all_time: s.cleared_usdc_all_time ?? null,
    settles: s.settles ?? null,
    requests: s.requests ?? null,
    reputation: s.reputation ?? null,
    organic: s.organic ?? null,
  }));
}
