// v50: the failure guard for the two stored-snapshot read routes (GET /api/finding and
// GET /api/daily-brief). No new endpoints, no new pages.
//
// What v50 adds:
//   (1) withTimeout(p, ms, label) — settles at most `ms` after a promise, never rejects, never
//       hangs (used for every D1 read on those two routes, GUARD_READ_TIMEOUT_MS = 4000);
//   (2) guardErrorClass(e) — a SHORT error class only ('timeout' | 'd1_read_failed' |
//       'upstream_failed' | 'bad_payload' | 'unavailable'), never raw upstream text;
//   (3) guardedUnavailableBody() — HTTP 200 { ok:false, unavailable:true, error:'<class>',
//       read_at:null, source, day, baseline_day } for /api/finding and /api/daily-brief when a
//       read hangs or a handler throws (no 500, no hang);
//   (4) the last healthy payload of each route cached in D1 (table route_payload_cache) and served
//       STALE (stale:true + its ORIGINAL read_at) when a later read fails;
//   (5) healthy responses are unchanged in shape (no ok / stale / read_at added);
//   (6) version / docs / llms.txt / MCP note move to 50.0.0.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GUARD_READ_TIMEOUT_MS, GUARD_ROUTE_BUDGET_MS, GUARD_ERROR_CLASSES, GUARD_SOURCE,
  withTimeout, guardErrorClass, guardedUnavailableBody, findingCacheKey, RouteGuardError,
} from '../worker/index.js';
import { dailyFinding } from '../worker/finding.js';
import { llmsTxt } from '../worker/lib.js';
import { MCP_TOOLS, BOARD_VERSION, mcpServerCardV1, mcpDescription } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const WORKER_SRC = fs.readFileSync(path.join(root, 'worker/index.js'), 'utf8');

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures: two stored days in the compact snapshot shape makeSnapshot writes ──
const row = (slug, v = null, o = null, a = null, d = null, p = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, f,
});
const snap = (day, rows, extra = {}) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...extra });
const BASE_ROWS = [
  row('deepseek-v4-flash-0731', [0.14, 0.28], [0.14, 0.28], [0.12, 0.24], [0.098, 0.39], [0.11, 0.48]),
  row('gpt-4o-mini', [0.15, 0.6], [0.15, 0.6], [0.1, 0.4], [0.2, 0.8], [0.13, 0.52]),
  row('gemini-4-carbon', [1.25, 5], [1.25, 5], [1.1, 4.4], [0.98, 3.9], [0.98, 4.8]),
];
const meta = () => ({ counts: { venice_text_priced: 3, openrouter_priced: 3, deepinfra_priced: 3, antseed_models: 3, surplus_markets: 10 }, antseed: { sellers: 5, settled_24h_usd: 10 }, surplus: { spot_ok: true, markets: 10 } });
const PREV = snap('2026-12-31', BASE_ROWS, meta());
// a genuine both-day move: Venice cuts deepseek to 0.09, so Venice is the cheapest venue for the pick
const CUR = snap('2027-01-01', BASE_ROWS.map((r) => (r.s === 'deepseek-v4-flash-0731' ? { ...r, v: [0.09, 0.28] } : r)), meta());

const ORIGIN = 'https://app-price-board.example';
const ctx = { waitUntil: (p) => { try { Promise.resolve(p).catch(() => {}); } catch { /* ignore */ } } };
const worker = (await import('../worker/index.js?t=v50')).default;

/** A D1 stub for this file: the snapshots table (with hang / reject switches), the v50
 *  route_payload_cache table, and nothing else. */
function makeD1({ snaps = [PREV, CUR], hangSnapshots = false, rejectSnapshots = false } = {}) {
  const rows = new Map(snaps.map((s) => [s.day, { day: s.day, json: JSON.stringify(s), created_at: s.fetched_at }]));
  const cache = new Map(); // `${route}|${key}` -> { read_at, cached_at, payload }
  const state = { hangSnapshots, rejectSnapshots, ddl: [], reads: 0, writes: 0 };
  const never = () => new Promise(() => {});
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) {
          if (state.rejectSnapshots) throw new Error('SQLITE_ERROR: snapshots table locked on db-internal.example');
          return rows.has(args[0]) ? { json: rows.get(args[0]).json } : null;
        }
        if (/FROM route_payload_cache WHERE route = \? AND key = \?/.test(sql)) {
          const r = cache.get(`${args[0]}|${args[1]}`);
          return r ? { read_at: r.read_at, payload: r.payload } : null;
        }
        if (/FROM brief_posts WHERE day = \?/.test(sql)) return null;
        return null;
      },
      async all() {
        if (/SELECT day, json FROM snapshots ORDER BY day DESC LIMIT \?/.test(sql)) {
          if (state.hangSnapshots) return never();
          if (state.rejectSnapshots) throw new Error('D1_ERROR: snapshot read refused at https://db-internal.example/path?token=abc');
          const list = [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 60);
          return { results: list.map((r) => ({ day: r.day, json: r.json })) };
        }
        return { results: [] };
      },
      async run() {
        state.writes++;
        if (/CREATE TABLE IF NOT EXISTS route_payload_cache/.test(sql)) { state.ddl.push('route_payload_cache'); return { success: true }; }
        if (/INSERT OR REPLACE INTO route_payload_cache/.test(sql)) {
          cache.set(`${args[0]}|${args[1]}`, { read_at: args[2], cached_at: args[3], payload: args[4] });
          return { success: true };
        }
        return { success: true };
      },
    };
    return s;
  };
  return { state, cache, rows, prepare: (sql) => { state.reads++; return stmt(sql); }, async batch() { return []; } };
}

const get = async (p, e) => {
  const t0 = Date.now();
  const res = await worker.fetch(new Request(ORIGIN + p), e, ctx);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, ct: res.headers.get('content-type') ?? '', cc: res.headers.get('cache-control') ?? '', text, body, ms: Date.now() - t0, res };
};

// ── 1. the timeout helper ──
await test('withTimeout: settles with the value when the promise resolves in time, with { ok:false, timedOut:true, error:"timeout" } when it hangs, and never rejects', async () => {
  assert.equal(GUARD_READ_TIMEOUT_MS, 4000, 'every D1 read on the two guarded routes is bounded at ~4s');
  assert.equal(GUARD_ROUTE_BUDGET_MS, 5000, 'the whole guarded handler stays inside 5s');
  const ok = await withTimeout(Promise.resolve({ a: 1 }), 500, 'snapshots');
  assert.deepEqual(ok, { ok: true, timedOut: false, value: { a: 1 } }, 'a fast read passes its value through untouched');
  const sync = await withTimeout(7, 50, 'value');
  assert.equal(sync.ok, true);
  assert.equal(sync.value, 7, 'a plain value is wrapped, not dropped');
  const t0 = Date.now();
  const slow = await withTimeout(new Promise(() => {}), 40, 'snapshots');
  const waited = Date.now() - t0;
  assert.equal(slow.ok, false);
  assert.equal(slow.timedOut, true, 'a promise that never settles is a timeout, not a hang');
  assert.equal(slow.error, 'timeout');
  assert.equal(slow.label, 'snapshots');
  assert.ok(waited >= 30 && waited < 1500, `the timer settled it after ~40ms (waited ${waited}ms)`);
  assert.equal(GUARD_ERROR_CLASSES.includes(slow.error), true, 'the class is one of the documented classes');
  // a rejection is a class, never a throw
  const bad = await withTimeout(Promise.reject(new Error('D1_ERROR: table snapshots missing at https://secret-host.example/x')), 500, 'snapshots');
  assert.equal(bad.ok, false);
  assert.equal(bad.timedOut, false);
  assert.equal(bad.error, 'd1_read_failed');
  assert.ok(!JSON.stringify(bad).includes('secret-host'), 'the rejection message never rides on the result');
  // garbage ms falls back to the default instead of hanging forever
  const weird = await withTimeout(Promise.resolve('v'), 'not-a-number', 'x');
  assert.equal(weird.ok, true);
  assert.equal(weird.value, 'v');
});

await test('guardErrorClass: short classes only — the raw upstream text, host and token never survive; RouteGuardError carries its class', () => {
  assert.deepEqual(GUARD_ERROR_CLASSES, ['timeout', 'd1_read_failed', 'upstream_failed', 'bad_payload', 'unavailable']);
  const cases = [
    [new Error('The operation was aborted due to timeout'), 'timeout'],
    [new Error('D1_ERROR: no such table: snapshots'), 'd1_read_failed'],
    [new Error('fetch failed: connect ECONNREFUSED upstream'), 'upstream_failed'],
    [new Error('Unexpected token < in JSON at position 0'), 'bad_payload'],
    [new Error('boom at https://secret.internal.example/api?key=abc123'), 'unavailable'],
    [new RouteGuardError('timeout', 'snapshots'), 'timeout'],
  ];
  for (const [err, cls] of cases) {
    const got = guardErrorClass(err);
    assert.equal(got, cls, `${err.message} -> ${got}`);
    assert.equal(GUARD_ERROR_CLASSES.includes(got), true, `${got} is one of the documented classes`);
    assert.equal(/\s|http|secret|token|key=|ECONN|SQLITE/i.test(got), false, `the class is a short token, not text: ${got}`);
  }
  const rg = new RouteGuardError('not-a-class', 'snapshots');
  assert.equal(rg.errorClass, 'unavailable', 'an unknown class is coerced into the documented set');
  assert.equal(rg.name, 'RouteGuardError');
  assert.equal(guardErrorClass(null), 'unavailable');
});

await test('guardedUnavailableBody: the exact ok:false shape, short class only, read_at null, a day echoed only when it is a UTC day', () => {
  const b = guardedUnavailableBody({ error: 'timeout', day: '2026-12-31' });
  assert.deepEqual(Object.keys(b), ['ok', 'unavailable', 'error', 'read_at', 'source', 'day', 'baseline_day'], 'exact key set and order');
  assert.equal(b.ok, false);
  assert.equal(b.unavailable, true);
  assert.equal(b.error, 'timeout');
  assert.equal(b.read_at, null, 'nothing was read, so read_at is null');
  assert.equal(b.source, GUARD_SOURCE);
  assert.equal(b.day, '2026-12-31', 'the day that was asked for');
  assert.equal(b.baseline_day, null, 'no baseline day was read');
  // never raw text, never an unknown class
  const raw = guardedUnavailableBody({ error: 'D1_ERROR: secret-host.example refused the read?token=abc' });
  assert.equal(raw.error, 'd1_read_failed');
  assert.ok(!JSON.stringify(raw).includes('secret-host') && !JSON.stringify(raw).includes('token'), 'no raw upstream text in the body');
  // a non-day day is null, never echoed blindly
  assert.equal(guardedUnavailableBody({ error: 'timeout', day: 'yesterday' }).day, null);
  assert.equal(guardedUnavailableBody({ error: 'timeout', baseline_day: '<script>' }).baseline_day, null);
  assert.equal(guardedUnavailableBody().error, 'unavailable');
});

await test('findingCacheKey: a stale copy can only be served for the SAME pin that was asked for (day / snapshot / read_at), never another day\'s numbers', () => {
  assert.equal(findingCacheKey({}), 'latest');
  assert.equal(findingCacheKey({ day: '2026-12-31' }), 'day=2026-12-31');
  assert.equal(findingCacheKey({ snapshot: '2026-12-31' }), 'snapshot=2026-12-31');
  assert.equal(findingCacheKey({ read_at: '2026-12-31T05:00:00.000Z' }), 'read_at=2026-12-31T05:00:00.000Z');
  assert.equal(findingCacheKey({ read_at: '2026-12-31T05:00:00.000Z', day: '2026-12-31' }), 'read_at=2026-12-31T05:00:00.000Z&day=2026-12-31');
  assert.notEqual(findingCacheKey({ day: '2026-12-31' }), findingCacheKey({}));
  assert.equal(findingCacheKey({ day: '  ' }), 'latest', 'a blank pin is no pin');
});

// ── 2. healthy responses are unchanged in shape ──
await test('worker: GET /api/finding healthy is byte-for-byte the same payload { fetched_at, ...finding } — no ok, no stale, no added required field — and it remembers the payload in D1', async () => {
  const db = makeD1();
  const r = await get('/api/finding', { DB: db });
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.equal(r.cc, 'public, max-age=300');
  assert.equal(r.body.pick?.slug, 'deepseek-v4-flash-0731', 'the both-day move is still picked');
  assert.equal(r.body.ok, undefined, 'no ok:true added to a healthy finding');
  assert.equal(r.body.stale, undefined, 'no stale flag on a healthy finding');
  assert.equal(r.body.unavailable, undefined);
  assert.equal(r.body.error, undefined);
  const expected = { fetched_at: r.body.fetched_at, ...dailyFinding([PREV, CUR], { origin: ORIGIN, generatedAt: r.body.fetched_at }) };
  assert.deepEqual(r.body, expected, 'the healthy body is exactly { fetched_at, ...dailyFinding() } — unchanged by v50');
  const cached = db.cache.get('finding|latest');
  assert.ok(cached, 'the healthy payload was remembered in route_payload_cache');
  assert.equal(cached.read_at, r.body.fetched_at, 'the cached copy keeps the read time of the data');
  assert.deepEqual(JSON.parse(cached.payload), r.body, 'the cached copy is the healthy body itself');
});

await test('worker: GET /api/daily-brief healthy is unchanged (200, max-age, no ok / stale / read_at added) and it remembers the brief in D1', async () => {
  const db = makeD1();
  const r = await get('/api/daily-brief', { DB: db });
  assert.equal(r.status, 200);
  assert.ok(r.ct.includes('application/json'));
  assert.ok(/^public, max-age=\d+$/.test(r.cc), `cache-control unchanged: ${r.cc}`);
  assert.equal(r.body.day, '2027-01-01');
  assert.equal(r.body.prev_day, '2026-12-31');
  assert.equal(r.body.ok, undefined);
  assert.equal(r.body.stale, undefined);
  assert.equal(r.body.read_at, undefined);
  assert.equal(r.body.unavailable, undefined);
  assert.equal(typeof r.body.text, 'string');
  assert.equal(r.body.post?.checked, true, 'the ready-to-post text is still checked against the brief');
  const cached = db.cache.get('daily_brief|latest');
  assert.ok(cached, 'the healthy brief was remembered in route_payload_cache');
  assert.equal(cached.read_at, r.body.fetched_at);
});

// ── 3. a failed read keeps the existing honest 503s, and a cached copy is served stale instead ──
await test('worker: an unreadable snapshots table with no cached copy keeps the honest 503 (no raw D1 text), and a 400 / 404 pin is never answered from the cache', async () => {
  const bad = await get('/api/finding', { DB: makeD1({ rejectSnapshots: true }) });
  assert.equal(bad.status, 503, 'the existing honest 503 is unchanged when nothing is cached');
  assert.equal(bad.body.unavailable, true);
  assert.ok(/stored snapshots could not be read/i.test(bad.body.error), bad.body.error);
  assert.ok(!bad.text.includes('db-internal.example') && !bad.text.includes('token=abc'), 'the raw D1 message never reaches the body');
  // a bad day (400) and a pin that is not stored (404) keep their status even with a cached 'latest'
  const db = makeD1();
  const first = await get('/api/finding', { DB: db });
  assert.equal(first.status, 200);
  assert.ok(db.cache.get('finding|latest'), 'a healthy payload is cached');
  db.state.rejectSnapshots = false;
  const malformed = await get('/api/finding?day=nope', { DB: db });
  assert.equal(malformed.status, 400, 'a malformed day is still 400');
  const missing = await get('/api/finding?day=1999-01-01', { DB: db });
  assert.equal(missing.status, 404, 'a pin that is not stored is still 404');
  // and a pin that asks for ANOTHER day is never served the cached 'latest'
  db.state.rejectSnapshots = true;
  const otherPin = await get('/api/finding?day=2026-12-31', { DB: db });
  assert.equal(otherPin.status, 503, 'a different pin is not answered from the latest cached copy');
  assert.equal(otherPin.body.stale, undefined);
});

await test('worker: when the snapshots read fails and a healthy finding is cached in D1, the cached copy is served STALE (200, stale:true, its ORIGINAL read_at, no-store)', async () => {
  const db = makeD1();
  const first = await get('/api/finding', { DB: db });
  assert.equal(first.status, 200);
  const original = first.body;
  const t0 = Date.now();
  db.state.rejectSnapshots = true;
  const stale = await get('/api/finding', { DB: db });
  assert.equal(stale.status, 200);
  assert.equal(stale.cc, 'no-store', 'a stale copy is never publicly cached');
  assert.equal(stale.body.stale, true, 'the copy says it is stale');
  assert.equal(stale.body.read_at, original.read_at, 'read_at is the ORIGINAL read time of the cached snapshot, not now');
  assert.ok(Date.parse(stale.body.read_at) <= t0, 'read_at is in the past, the time the data was read');
  assert.equal(stale.body.fetched_at, original.fetched_at, 'the cached payload keeps its own fetched_at');
  assert.deepEqual(stale.body, { ...original, stale: true }, 'every other number is the cached healthy finding, unchanged, plus stale:true');
});

await test('worker: the same stale fallback on /api/daily-brief — a failed snapshots read serves the cached brief with stale:true and its original read_at', async () => {
  const db = makeD1();
  const first = await get('/api/daily-brief', { DB: db });
  assert.equal(first.status, 200);
  db.state.rejectSnapshots = true;
  const stale = await get('/api/daily-brief', { DB: db });
  assert.equal(stale.status, 200);
  assert.equal(stale.cc, 'no-store');
  assert.equal(stale.body.stale, true);
  assert.equal(stale.body.read_at, first.body.fetched_at, 'the original read_at of the cached brief');
  const { stale: _s, read_at: _r, ...rest } = stale.body;
  assert.deepEqual(rest, first.body, 'the rest of the brief is the cached healthy brief, unchanged');
});

// ── 4. a HANGING D1: the guard answers 200 { ok:false, ... } inside the bound, never a hang ──
await test('worker: GET /api/finding with a HANGING snapshots read answers inside ~4s with HTTP 200 { ok:false, unavailable:true, error:"timeout", read_at:null, source, day, baseline_day } — never a hang, never a 500', async () => {
  const db = makeD1({ hangSnapshots: true });
  const r = await get('/api/finding?day=2026-12-31', { DB: db });
  assert.ok(r.ms < 5500, `answered inside the ~4s read bound + the budget (took ${r.ms}ms)`);
  assert.ok(r.ms >= 3800, `it really waited out the ~4s bound (took ${r.ms}ms)`);
  assert.equal(r.status, 200, 'HTTP 200, never 500/503 for a hung read');
  assert.equal(r.cc, 'no-store');
  assert.deepEqual(Object.keys(r.body), ['ok', 'unavailable', 'error', 'read_at', 'source', 'day', 'baseline_day']);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.error, 'timeout');
  assert.equal(r.body.read_at, null);
  assert.equal(r.body.source, GUARD_SOURCE);
  assert.equal(r.body.day, '2026-12-31', 'the day that was asked for is echoed');
  assert.equal(r.body.baseline_day, null);
  assert.equal(r.body.pick, undefined, 'never a payload of zeros or a made-up finding');
});

await test('worker: GET /api/finding with a HANGING read AND a cached healthy finding serves the cached copy stale inside the bound (no ok:false at all)', async () => {
  const db = makeD1();
  const first = await get('/api/finding', { DB: db });
  assert.equal(first.status, 200);
  db.state.hangSnapshots = true;
  const r = await get('/api/finding', { DB: db });
  assert.ok(r.ms < 5500, `answered inside the bound (took ${r.ms}ms)`);
  assert.equal(r.status, 200);
  assert.equal(r.body.stale, true);
  assert.equal(r.body.read_at, first.body.read_at, 'the original read_at of the cached finding (its stored snapshot read time)');
  assert.equal(r.body.fetched_at, first.body.fetched_at, 'the cached copy keeps the fetched_at it was computed at');
  assert.equal(r.body.ok, undefined, 'a stale copy is a real finding, not an ok:false body');
  assert.equal(r.body.pick?.slug, first.body.pick?.slug);
});

await test('worker: GET /api/daily-brief with a HANGING snapshots read answers inside ~4s with HTTP 200 { ok:false, unavailable:true, error:"timeout", ... } — never a hang, never a 500', async () => {
  const db = makeD1({ hangSnapshots: true });
  const r = await get('/api/daily-brief', { DB: db });
  assert.ok(r.ms < 5500, `answered inside the bound (took ${r.ms}ms)`);
  assert.equal(r.status, 200);
  assert.equal(r.cc, 'no-store');
  assert.deepEqual(Object.keys(r.body), ['ok', 'unavailable', 'error', 'read_at', 'source', 'day', 'baseline_day']);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.unavailable, true);
  assert.equal(r.body.error, 'timeout');
  assert.equal(r.body.read_at, null);
  assert.equal(r.body.day, null, 'no snapshot was read, so no day is claimed');
  assert.equal(r.body.baseline_day, null);
  assert.equal(r.body.text, undefined, 'no ready-to-post text is invented');
  assert.equal(r.body.counts, undefined, 'no zero counts');
});

// ── 5. a rejected/throwing handler read: a class only, never raw upstream text ──
await test('worker: a throwing env/handler on either route answers the same 200 ok:false body with a short class only — the thrown message (host, token) never reaches the response', async () => {
  const throwing = new Proxy({}, { get() { throw new Error('D1 bind failed at https://secret-host.example/api?token=abc123'); } });
  const f = await get('/api/finding', throwing);
  assert.equal(f.status, 200, 'never a 500 from a throwing handler');
  assert.equal(f.body.ok, false);
  assert.equal(f.body.unavailable, true);
  assert.equal(GUARD_ERROR_CLASSES.includes(f.body.error), true, `a documented class: ${f.body.error}`);
  assert.equal(f.body.read_at, null);
  assert.equal(f.body.source, GUARD_SOURCE);
  assert.deepEqual(Object.keys(f.body), ['ok', 'unavailable', 'error', 'read_at', 'source', 'day', 'baseline_day']);
  assert.ok(!f.text.includes('secret-host') && !f.text.includes('abc123') && !f.text.includes('token='), 'the raw error text never reaches the body');
  const b = await get('/api/daily-brief', throwing);
  assert.equal(b.status, 200);
  assert.equal(b.body.ok, false);
  assert.equal(b.body.unavailable, true);
  assert.equal(GUARD_ERROR_CLASSES.includes(b.body.error), true);
  assert.ok(!b.text.includes('secret-host') && !b.text.includes('abc123'), 'the raw error text never reaches the brief body');
  assert.equal(b.body.text, undefined);
});

await test('source: both guarded handlers are wrapped in try/catch, use withTimeout, and never put e.message / String(e) into a response body', () => {
  const sliceFn = (name) => {
    const i = WORKER_SRC.indexOf(`async function ${name}(`);
    assert.ok(i > 0, `${name} exists`);
    const j = WORKER_SRC.indexOf('\n}\n', i);
    return WORKER_SRC.slice(i, j);
  };
  for (const name of ['findingResponse', 'dailyBriefResponse']) {
    const src = sliceFn(name);
    assert.ok(/try\s*\{/.test(src) && /catch\s*\(e\)/.test(src), `${name} has a try/catch`);
    assert.ok(src.includes('withTimeout('), `${name} bounds its work with withTimeout`);
    assert.ok(src.includes('guardErrorClass(e)'), `${name} classifies a thrown error, never its text`);
    assert.ok(src.includes('guardedStalePayload('), `${name} tries the cached stale copy before failing`);
    assert.ok(src.includes('guardedUnavailableBody('), `${name} answers the ok:false body`);
    assert.ok(!/e\?\.message|e\.message|String\(e|\$\{e\}/.test(src), `${name} never puts the raw error text into a body`);
  }
  // both D1 reads those routes depend on go through the bounded reader
  const reads = WORKER_SRC.match(/readSnapshotsStrictBounded\(env, \d+\)/g) ?? [];
  assert.ok(reads.length >= 2, `findingPayload and briefPair use the bounded reader (${reads.length} call sites)`);
  assert.ok(!/async function (briefPair|findingPayload)[\s\S]{0,900}?await readSnapshotsStrict\(/.test(WORKER_SRC), 'neither route still waits on the unbounded reader');
  // no long-hex literal was added by v50 (the deploy scanner rejects them)
  const hex = WORKER_SRC.match(/[0-9a-fA-F]{40,}/g) ?? [];
  assert.equal(hex.length, 0, `worker/index.js carries no long hex literal: ${hex.map((h) => h.slice(0, 12)).join(', ')}`);
  // the two routes never fetch an upstream price list, so D1 is the only read to bound
  const guardSrc = WORKER_SRC.slice(WORKER_SRC.indexOf('// ── v50: the failure guard'), WORKER_SRC.indexOf('// ── v50: the failure guard') + 9000);
  assert.ok(!/fetch\(/.test(guardSrc), 'the v50 guard adds no upstream fetch');
});

// ── 6. version / docs / llms.txt / MCP note wiring ──
await test('wiring: version 54.0.0 in package.json / BOARD_VERSION / the server card / registry manifest; llms.txt, the MCP note and /api-docs describe the v50 guard; npm test runs this file', () => {
  assert.equal(BOARD_VERSION, '54.0.0');
  assert.equal(PKG.version, '54.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '54.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '54.0.0');
  assert.ok(PKG.description.includes('v50'), 'package.json describes v50');
  assert.ok(/guard/i.test(PKG.description), 'the description names the guard');
  const llms = llmsTxt({ origin: ORIGIN, fetchedAt: '2027-01-01T00:00:00.000Z', counts: { matched: 3, venice_text_priced: 3 } });
  for (const s of ['v50', 'ok:false', 'stale:true', 'route_payload_cache', 'GUARD_READ_TIMEOUT_MS']) {
    assert.ok(String(llms).includes(s), `llms.txt names ${s}`);
  }
  const desc = JSON.stringify(mcpDescription(ORIGIN));
  for (const s of ['v50', 'ok:false', 'stale:true', 'timeout']) assert.ok(desc.includes(s), `the MCP description note names ${s}`);
  const tool = MCP_TOOLS.find((t) => t.name === 'daily_finding');
  assert.ok(tool.description.includes('v50'), 'the daily_finding tool note names v50');
  const pkgScripts = PKG.scripts.test;
  assert.ok(pkgScripts.includes('test/v50.test.mjs'), 'npm test runs this file');
  const apiDocs = fs.readFileSync(path.join(root, 'worker/site-pages.js'), 'utf8');
  assert.ok(/v50/.test(apiDocs), '/api-docs (site-pages.js) mentions v50');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
