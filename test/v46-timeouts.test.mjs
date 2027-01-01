// v46.4 timeout gate: every upstream fetch on the AntSeed cleared path carries an explicit short
// timeout (~4000ms) so a slow antseedstats host or Base RPC can never hang GET /api/antseed-cleared.
//
// The live board times out / 500s on GET /api/antseed-cleared while /api/cleared answers 200 — a
// hung upstream is the likely cause. These tests hold that line:
//   1. the timeout constants: ANTSEED_SELLERS_TIMEOUT_MS, RPC_ATTEMPT_TIMEOUT_MS,
//      CROSSCHECK_ATTEMPT_TIMEOUT_MS are 4000ms; the read budgets are 12000ms;
//   2. a static scan of worker/antseed-cleared.js: every fetch call site passes
//      `signal: AbortSignal.timeout(...)` and no bare long literal timeout is left;
//   3. a static scan of worker/index.js: every antseedstats.com call has an explicit
//      ANTSEED_HTTP_TIMEOUT_MS (4000), the sellers read is called with timeoutMs
//      ANTSEED_SELLERS_TIMEOUT_MS, and /api/antseed-cleared bounds the board read through
//      boardForClearedRoute (never a fresh full board read);
//   4. fetchAntSeedCleared aborts a hanging fetch and returns the guarded payload (ok:false,
//      unavailable, nulls, never a throw);
//   5. fetchAntSeedOnchainCrosscheck never throws when the RPC and the sellers host both hang;
//   6. the route itself: with every board source hanging, GET /api/antseed-cleared still answers
//      200 JSON ok:true (the sellers read from antseedstats) within the board-read bound (~4s),
//      with the ask column null — never a 500 and never a hang.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchAntSeedCleared, fetchAntSeedOnchainCrosscheck,
  ANTSEED_SELLERS_TIMEOUT_MS, RPC_ATTEMPT_TIMEOUT_MS, RPC_READ_BUDGET_MS,
  CROSSCHECK_ATTEMPT_TIMEOUT_MS, CROSSCHECK_BUDGET_MS, ANTSEED_SELLERS_URL,
} from '../worker/antseed-cleared.js';
import { fakeD1, stubFetch, ANTSEED_SELLERS } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const CLEARED_SRC = fs.readFileSync(path.join(root, 'worker/antseed-cleared.js'), 'utf8');
const INDEX_SRC = fs.readFileSync(path.join(root, 'worker/index.js'), 'utf8');

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

const ORIGIN = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v46timeouts=${++seq}`)).default;
const READ_AT = '2027-01-01T18:00:00.000Z';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1. the timeout constants ─────────────────────────────────────────────────────────────────────
await test('v46.4 timeouts: the antseedstats sellers read, every RPC attempt and the cross-check attempt abort at 4000ms; the read budgets are 12000ms', () => {
  assert.equal(ANTSEED_SELLERS_TIMEOUT_MS, 4000, 'ANTSEED_SELLERS_TIMEOUT_MS is 4000ms');
  assert.equal(RPC_ATTEMPT_TIMEOUT_MS, 4000, 'RPC_ATTEMPT_TIMEOUT_MS is 4000ms');
  assert.equal(CROSSCHECK_ATTEMPT_TIMEOUT_MS, ANTSEED_SELLERS_TIMEOUT_MS, 'the cross-check attempt uses the same 4000ms');
  assert.equal(RPC_READ_BUDGET_MS, 12000, 'the RPC read budget is 12s');
  assert.equal(CROSSCHECK_BUDGET_MS, 12000, 'the cross-check budget is 12s');
});

// ── 2. static scan: worker/antseed-cleared.js ───────────────────────────────────────────────────
await test('v46.4 timeouts: every fetch call site in worker/antseed-cleared.js passes signal: AbortSignal.timeout(...) and no bare long literal timeout remains', () => {
  const sites = [...CLEARED_SRC.matchAll(/await fetchImpl\(rpcUrl, \{/g)];
  assert.equal(sites.length, 2, 'two RPC fetch call sites (rpcPostOnce + getLogsOnce)');
  for (const m of sites) {
    const around = CLEARED_SRC.slice(m.index, m.index + 260);
    assert.ok(/signal: AbortSignal\.timeout\(/.test(around), `RPC fetch at offset ${m.index} carries AbortSignal.timeout`);
  }
  const sellerSites = [...CLEARED_SRC.matchAll(/doFetch\(sellersUrl, \{/g)];
  assert.equal(sellerSites.length, 2, 'two antseedstats sellers fetch call sites (fetchAntSeedCleared + the cross-check)');
  for (const m of sellerSites) {
    const around = CLEARED_SRC.slice(m.index, m.index + 320);
    assert.ok(/signal: AbortSignal\.timeout\(/.test(around), `sellers fetch at offset ${m.index} carries AbortSignal.timeout`);
  }
  assert.equal((CLEARED_SRC.match(/signal: AbortSignal\.timeout\(/g) ?? []).length, 4, 'exactly 4 signal-bearing fetch sites: no fetch on this path without a timeout');
  assert.equal(/\bAbortSignal\.timeout\(\d+\)/.test(CLEARED_SRC), false, 'no bare numeric literal timeout in the source (all come from named constants)');
  assert.ok(/timeoutMs = ANTSEED_SELLERS_TIMEOUT_MS/.test(CLEARED_SRC), 'fetchAntSeedCleared defaults to ANTSEED_SELLERS_TIMEOUT_MS');
  assert.ok(/timeoutMs = CROSSCHECK_ATTEMPT_TIMEOUT_MS/.test(CLEARED_SRC), 'the cross-check defaults to CROSSCHECK_ATTEMPT_TIMEOUT_MS');
  assert.ok(/sellersTimeoutMs = ANTSEED_SELLERS_TIMEOUT_MS/.test(CLEARED_SRC), 'the cross-check sellers fetch defaults to ANTSEED_SELLERS_TIMEOUT_MS');
});

// ── 3. static scan: worker/index.js ─────────────────────────────────────────────────────────────
await test('v46.4 timeouts: every antseedstats.com call in worker/index.js has an explicit 4000ms timeout, the sellers read is passed ANTSEED_SELLERS_TIMEOUT_MS, and /api/antseed-cleared bounds the board read', () => {
  assert.ok(/const ANTSEED_HTTP_TIMEOUT_MS = 4000;/.test(INDEX_SRC), 'ANTSEED_HTTP_TIMEOUT_MS is 4000');
  const getJsonCalls = [...INDEX_SRC.matchAll(/getJson\((URLS\.antseed[A-Za-z]*|`\$\{URLS\.antseedPrices\}[^`]*`)[^)]*\)/g)].map((m) => m[0]);
  assert.ok(getJsonCalls.length >= 5, `the antseedstats getJson calls are found (${getJsonCalls.length})`);
  for (const c of getJsonCalls) {
    assert.ok(c.includes('ANTSEED_HTTP_TIMEOUT_MS'), `antseedstats call carries the explicit timeout: ${c.slice(0, 90)}`);
  }
  assert.ok(/payload = await fetchAntSeedCleared\(\{[\s\S]{0,220}timeoutMs: ANTSEED_SELLERS_TIMEOUT_MS/.test(INDEX_SRC), 'readAntSeedCleared passes timeoutMs: ANTSEED_SELLERS_TIMEOUT_MS');
  const fn = INDEX_SRC.slice(INDEX_SRC.indexOf('async function antseedClearedResponse'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.ok(body.includes('boardForClearedRoute(env)'), 'antseedClearedResponse reads the board through the bounded helper');
  assert.equal(/getBoard\(env, \{ fresh \}\)/.test(body), false, 'antseedClearedResponse never triggers a fresh full board read');
  const helper = INDEX_SRC.slice(INDEX_SRC.indexOf('async function boardForClearedRoute'), INDEX_SRC.indexOf('async function boardForClearedRoute') + 900);
  assert.ok(/setTimeout\(/.test(helper) && /Promise\.race\(\[pending, timeout\]\)/.test(helper), 'boardForClearedRoute races the board read against a short timer');
  assert.ok(/clearTimeout\(timer\)/.test(helper), 'the timer is cleared when the board answers first');
});

// ── 4. fetchAntSeedCleared: the signal and the abort ─────────────────────────────────────────────
await test('v46.4 timeouts: fetchAntSeedCleared passes an AbortSignal on its request and aborts a hanging upstream, returning ok:false unavailable with nulls — never a throw', async () => {
  // the default call passes a real AbortSignal on the init
  let seen = null;
  const good = await fetchAntSeedCleared({
    fetchImpl: async (url, init) => { seen = init?.signal ?? null; return new Response(JSON.stringify(ANTSEED_SELLERS), { status: 200 }); },
    now: () => READ_AT,
  });
  assert.ok(seen instanceof AbortSignal, 'the request carries an AbortSignal');
  assert.equal(good.ok, true, 'the good read is ok:true');

  // a hanging upstream that only settles on abort: the short timeout fires and the read is guarded
  const hanging = (url, init) => new Promise((_, reject) => {
    assert.ok(init?.signal instanceof AbortSignal, 'the hanging request carries an AbortSignal');
    init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
  });
  // Node's AbortSignal.timeout timer is unref'd, so a ref'd timer keeps the loop alive while the
  // abort fires (a Cloudflare Worker request holds the loop on its own).
  const keep = setTimeout(() => {}, 5000);
  const t0 = Date.now();
  const out = await fetchAntSeedCleared({ fetchImpl: hanging, asks: null, now: () => READ_AT, timeoutMs: 30 });
  const elapsed = Date.now() - t0;
  clearTimeout(keep);
  assert.ok(elapsed < 1500, `the aborted read returned in ${elapsed}ms (well under the 4000ms default)`);
  assert.equal(out.ok, false, 'a timed-out read is ok:false');
  assert.equal(out.unavailable, true, 'a timed-out read is marked unavailable');
  assert.equal(out.read_at, READ_AT, 'read_at is kept');
  assert.ok(out.source && out.source.url === ANTSEED_SELLERS_URL, 'the source block is kept');
  assert.deepEqual(out.sellers, [], 'no seller row is invented');
  assert.ok(/abort|timeout/i.test(String(out.error)), `the error names the abort: ${out.error}`);
});

// ── 5. fetchAntSeedOnchainCrosscheck: both hosts hanging ────────────────────────────────────────
await test('v46.4 timeouts: fetchAntSeedOnchainCrosscheck never throws or hangs when the Base RPC and the sellers host both hang — ok:false with nulls', async () => {
  const hanging = (url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
  });
  const keep = setTimeout(() => {}, 5000);
  const t0 = Date.now();
  const out = await fetchAntSeedOnchainCrosscheck({
    fetchImpl: hanging, now: () => READ_AT, maxRetries: 1, timeoutMs: 25, sellersTimeoutMs: 25, budgetMs: 500, sleep: async () => {},
  });
  const elapsed = Date.now() - t0;
  clearTimeout(keep);
  assert.ok(elapsed < 2000, `the cross-check returned in ${elapsed}ms`);
  assert.equal(out.ok, false, 'a timed-out cross-check is ok:false');
  assert.ok(/unavailable/i.test(String(out.note ?? '')), 'the payload says unavailable');
  assert.ok(Array.isArray(out.sellers), 'sellers is a list');
  for (const s of out.sellers) assert.equal(s.cleared_usdc_24h, null, 'no figure is 0 or invented');
});

// ── 6. the route with a hanging board read ──────────────────────────────────────────────────────
await test('v46.4 timeouts: with every board source HANGING, GET /api/antseed-cleared still answers 200 JSON ok:true (sellers from antseedstats around the 4s board-read bound) — never a 500 and never a hang', async () => {
  stubFetch({});
  // every board source hangs forever (never settles); only the antseedstats sellers URL answers
  globalThis.fetch = (url) => {
    const u = String(url);
    if (/antseedstats\.com\/api\/v1\/sellers/.test(u)) return Promise.resolve(new Response(JSON.stringify(ANTSEED_SELLERS), { status: 200 }));
    return new Promise(() => {});
  };
  const worker = await freshWorker();
  const env = { DB: fakeD1() };
  const t0 = Date.now();
  const res = await worker.fetch(new Request(`${ORIGIN}/api/antseed-cleared`), env, ctx);
  const elapsed = Date.now() - t0;
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(res.status, 200, 'HTTP 200, never a 500');
  assert.equal((res.headers.get('content-type') ?? '').split(';')[0], 'application/json', 'JSON content type');
  assert.ok(elapsed < 6500, `the route answered in ${elapsed}ms (board read bounded at 4000ms)`);
  assert.equal(body.ok, true, 'the sellers read from antseedstats is still ok:true');
  assert.ok(Array.isArray(body.sellers) && body.sellers.length > 0, 'the seller rows are there');
  assert.equal(body.read_at, body.read_at && String(body.read_at), 'read_at is present');
  assert.ok(body.source && body.source.url === ANTSEED_SELLERS_URL, 'the source block is present');
  for (const s of body.sellers) assert.equal(s.ask, null, 'with the board unavailable the ask column is null, never 0');
  assert.ok(!/board failed/i.test(text), 'never the generic board failed body');
});

await sleep(0);
console.log(`\n${passed} passed, ${failed} failed`);
