// worker/index.js — the live inference price board.
// Fetches Venice's and OpenRouter's public model lists and AntSeed's trusted listings at request time
// (cached ~10 min in memory, per isolate), reads DIEM supply/staked from Base, stores one snapshot per
// UTC day in D1 (table `snapshots`), and serves the page + a JSON API for agents.
//
// Routes:
//   GET /                         the board (public/index.html)
//   GET /api/prices               every row: Venice, OpenRouter, AntSeed, cheapest place, % gap
//   GET /api/model?slug=<id>      one model, with its history
//   GET /api/changes              what changed vs the last stored UTC day snapshot
//   GET /api/cheapest?n=20        matched models ranked by cheapest blended price
//   GET /api/history?slug=<id>    price per source by day, from snapshots
//   GET /api/diem                 DIEM supply and staked (counts only), from Base
//   GET /api/antseed              AntSeed network summary (antseedstats.com, CC BY 4.0)
//   GET /api/health               what is fresh and what failed
// Everything JSON carries fetched_at and source. A failed read is null, never 0.

import {
  URLS, DIEM, BLEND, BLEND_BASIS,
  parseVenice, parseOpenRouter, parseAntSeed, buildRows, cheapestList,
  makeSnapshot, diffSnapshots, historyFor, findRow, parseDiem, normalizeId,
} from './lib.js';

const SOURCES = {
  venice: { url: URLS.venice, note: 'model_spec.pricing.{input,output}.usd, USD per 1M tokens, read from the public list' },
  openrouter: { url: URLS.openrouter, note: 'pricing.{prompt,completion} per token x 1e6, read from the public list' },
  antseed: { url: URLS.antseedPrices, note: 'antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com); trusted sellers only, cheapest listing per model' },
  diem: { url: 'https://mainnet.base.org eth_call', note: 'DIEM ERC-20 totalSupply() and totalStaked() on Base; counts only' },
};

const CACHE_MS = 10 * 60 * 1000;
const mem = { board: null, boardAt: 0, inflight: null };

const nowIso = () => new Date().toISOString();
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);

async function getJson(url, ms = 12000) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'automato-price-board' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function rpcCall(to, data, ms = 8000) {
  let lastErr = null;
  for (const rpc of DIEM.rpcs) {
    try {
      const r = await fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
        signal: AbortSignal.timeout(ms),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (j?.result && typeof j.result === 'string') return j.result;
      throw new Error(j?.error?.message ?? 'no result');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('rpc unavailable');
}

async function readDiem() {
  try {
    const [supplyHex, stakedHex] = await Promise.all([
      rpcCall(DIEM.contract, DIEM.supplySelector),
      rpcCall(DIEM.contract, DIEM.stakedSelector),
    ]);
    const d = parseDiem(supplyHex, stakedHex);
    if (!d) return { unavailable: true, reason: 'unreadable response', fetched_at: nowIso(), source: 'base eth_call' };
    return { ...d, fetched_at: nowIso(), source: 'Base eth_call: totalSupply() and totalStaked() on DIEM, counts only' };
  } catch (e) {
    return { unavailable: true, reason: String(e?.message ?? e).slice(0, 120), fetched_at: nowIso(), source: 'base eth_call' };
  }
}

async function readAntSeed() {
  const out = { ok: false, fetched_at: nowIso(), source: 'antseedstats.com/api/v1' };
  try {
    // trusted listings: the cheapest offer per model, up to the API's 1000-row page cap
    const p1 = await getJson(URLS.antseedPrices);
    let listings = Array.isArray(p1?.data?.listings) ? p1.data.listings : [];
    const total = Number(p1?.data?.total ?? listings.length);
    if (total > listings.length && listings.length >= 1000) {
      try {
        const p2 = await getJson(`${URLS.antseedPrices}&offset=${listings.length}`);
        if (Array.isArray(p2?.data?.listings)) listings = listings.concat(p2.data.listings);
      } catch { /* a partial list is still a list; say so below */ }
    }
    out.listings = listings;
    out.listings_total = total;
    out.listings_read = listings.length;
    out.partial = listings.length < total;
    out.ok = listings.length > 0;
    out.as_of_block = p1?.meta?.as_of_block ?? null;
    out.generated_at = p1?.meta?.generated_at ?? null;
    out.source = 'antseedstats.com/api/v1/prices?trusted=true (CC BY 4.0, antseedstats.com)';
  } catch (e) {
    out.error = String(e?.message ?? e).slice(0, 120);
    return out;
  }
  try {
    const s = await getJson(URLS.antseedSummary);
    const d = s?.data ?? {};
    out.sellers = Number.isFinite(Number(d?.active_users?.sellers)) ? Number(d.active_users.sellers) : null;
    out.buyers_24h = d?.windows?.['24h']?.buyers ?? null;
    out.settled_24h_usd = d?.windows?.['24h']?.settled_usd ?? null;
    out.settled_7d_usd = d?.windows?.['7d']?.settled_usd ?? null;
    out.settles_lifetime = d?.lifetime?.settles ?? null;
    out.as_of_ts = s?.meta?.as_of_ts ?? null;
  } catch { /* summary is a bonus; listings alone still build the board */ }
  return out;
}

/** Build (or reuse for ~10 min) the whole board. Every upstream failure is recorded, never hidden. */
async function getBoard(env, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && mem.board && now - mem.boardAt < CACHE_MS) return mem.board;
  if (mem.inflight) return mem.inflight;
  mem.inflight = (async () => {
    const fetched_at = nowIso();
    const errors = {};
    const [vRes, oRes, asRes, diem] = await Promise.all([
      getJson(URLS.venice).catch((e) => ((errors.venice = String(e?.message ?? e).slice(0, 120)), null)),
      getJson(URLS.openrouter).catch((e) => ((errors.openrouter = String(e?.message ?? e).slice(0, 120)), null)),
      readAntSeed(),
      readDiem(),
    ]);
    const venice = vRes ? parseVenice(vRes) : [];
    const openrouter = oRes ? parseOpenRouter(oRes) : [];
    const antseedMap = parseAntSeed(asRes.listings ?? []);
    const rows = buildRows(venice, openrouter, antseedMap);
    const matchedOr = rows.filter((r) => r.openrouter).length;
    const matchedAs = rows.filter((r) => r.antseed).length;
    const antseed = {
      ok: asRes.ok === true,
      source: asRes.source,
      fetched_at: asRes.fetched_at,
      error: asRes.error ?? null,
      listings_read: asRes.listings_read ?? 0,
      listings_total: asRes.listings_total ?? null,
      partial: asRes.partial === true,
      models: antseedMap.size,
      models_matched: matchedAs,
      sellers: asRes.sellers ?? null,
      buyers_24h: asRes.buyers_24h ?? null,
      settled_24h_usd: asRes.settled_24h_usd ?? null,
      settled_7d_usd: asRes.settled_7d_usd ?? null,
      as_of_block: asRes.as_of_block ?? null,
      note: asRes.ok ? null : 'antseedstats.com did not answer; the AntSeed column is empty, not zero',
    };
    const board = {
      fetched_at,
      cache_seconds: Math.round(CACHE_MS / 1000),
      blend_basis: BLEND_BASIS,
      blend_weights: BLEND,
      counts: {
        venice_text_priced: rows.length,
        openrouter_priced: openrouter.length,
        matched_openrouter: matchedOr,
        antseed_models: antseedMap.size,
        matched_antseed: matchedAs,
        matched_any: rows.filter((r) => r.matched).length,
      },
      diem: diem.unavailable ? diem : { ...diem },
      antseed,
      sources: SOURCES,
      errors,
      rows,
    };
    board.cheapest = cheapestList(rows, 20);
    mem.board = board;
    mem.boardAt = Date.now();
    return board;
  })();
  try {
    return await mem.inflight;
  } finally {
    mem.inflight = null;
  }
}

// ── D1: one snapshot per UTC day, written on the first request of the day ──
async function ensureSnapshots(env) {
  if (!env?.DB) return false;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS snapshots (day TEXT PRIMARY KEY, json TEXT NOT NULL, created_at TEXT NOT NULL)').run();
    return true;
  } catch {
    return false;
  }
}

async function loadSnapshots(env, limit = 60) {
  if (!env?.DB) return [];
  try {
    const r = await env.DB.prepare('SELECT day, json FROM snapshots ORDER BY day DESC LIMIT ?').bind(limit).all();
    return (r?.results ?? []).map((x) => { try { return JSON.parse(x.json); } catch { return null; } }).filter(Boolean).reverse();
  } catch {
    return [];
  }
}

/** Store today's snapshot once (first request of the UTC day). Returns { stored, day }. */
async function storeDailySnapshot(env, board) {
  const day = utcDay();
  if (!env?.DB) return { stored: false, day, reason: 'no database bound' };
  if (!(await ensureSnapshots(env))) return { stored: false, day, reason: 'database unavailable' };
  try {
    const existing = await env.DB.prepare('SELECT day FROM snapshots WHERE day = ?').bind(day).first();
    if (existing) return { stored: false, day, reason: 'already stored today' };
    const snap = makeSnapshot(board, day);
    await env.DB.prepare('INSERT OR IGNORE INTO snapshots (day, json, created_at) VALUES (?, ?, ?)').bind(day, JSON.stringify(snap), nowIso()).run();
    return { stored: true, day };
  } catch (e) {
    return { stored: false, day, reason: String(e?.message ?? e).slice(0, 120) };
  }
}

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body, null, 1), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60', 'access-control-allow-origin': '*', ...extra },
  });

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV of the board, for anyone who wants it in a sheet. */
function boardCsv(board) {
  const head = ['slug', 'name', 'venice_in', 'venice_out', 'openrouter_in', 'openrouter_out', 'antseed_in', 'antseed_out', 'antseed_seller', 'cheapest', 'cheapest_blend', 'gap_pct', 'vs_openrouter_cheaper', 'vs_openrouter_gap_pct', 'fetched_at'];
  const lines = [head.join(',')];
  for (const r of board.rows) {
    lines.push([
      r.slug, r.name,
      r.venice?.input, r.venice?.output,
      r.openrouter?.input, r.openrouter?.output,
      r.antseed?.input, r.antseed?.output, r.antseed?.seller,
      r.cheapest?.source, r.cheapest?.blend, r.gap_pct,
      r.vs_openrouter?.cheaper, r.vs_openrouter?.gap_pct,
      board.fetched_at,
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

async function handleApi(req, env, url, boardIn) {
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const fresh = url.searchParams.get('fresh') === '1';
  const board = boardIn ?? (await getBoard(env, { fresh }));
  const fetched_at = board.fetched_at;

  if (p === '/api/prices') {
    return json({
      fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      counts: board.counts,
      errors: board.errors,
      diem: board.diem,
      antseed: board.antseed,
      rows: board.rows,
    });
  }
  if (p === '/api/cheapest') {
    const n = Math.max(1, Math.min(50, Number(url.searchParams.get('n')) || 20));
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, cheapest: cheapestList(board.rows, n) });
  }
  if (p === '/api/model') {
    const slug = url.searchParams.get('slug') ?? url.searchParams.get('id') ?? '';
    const row = findRow(board.rows, slug);
    if (!row) return json({ error: 'no model matches that slug', slug, fetched_at, hint: 'GET /api/prices lists every slug' }, 404);
    const snaps = await loadSnapshots(env, 60);
    const history = historyFor(snaps, row.slug);
    return json({ fetched_at, source: SOURCES, blend_basis: BLEND_BASIS, model: row, history: history.days, history_note: history.days.length ? null : 'no stored snapshot holds this model yet' });
  }
  if (p === '/api/history') {
    const slug = url.searchParams.get('slug') ?? '';
    if (!slug) return json({ error: 'slug is required', fetched_at, example: '/api/history?slug=gemini-4-carbon' }, 400);
    const row = findRow(board.rows, slug);
    const snaps = await loadSnapshots(env, 60);
    const history = historyFor(snaps, row?.slug ?? slug);
    return json({
      fetched_at,
      source: { snapshots: 'D1 table snapshots, one row per UTC day, written on the first request of the day' },
      slug: history.slug,
      days: history.days,
      note: history.days.length ? null : 'history starts the first UTC day the board was requested',
    });
  }
  if (p === '/api/changes') {
    const day = utcDay();
    const snaps = await loadSnapshots(env, 60);
    const today = snaps.find((s) => s.day === day) ?? null;
    const earlier = snaps.filter((s) => s.day < day);
    const prev = earlier.length ? earlier[earlier.length - 1] : null;
    const curSnap = today ?? makeSnapshot(board, day);
    const diff = diffSnapshots(prev, curSnap);
    return json({
      fetched_at,
      source: { now: SOURCES, snapshots: 'D1 table snapshots' },
      day,
      against_day: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
      today_stored: Boolean(today),
      changes: diff,
    });
  }
  if (p === '/api/diem') {
    return json({ fetched_at: board.diem.fetched_at ?? fetched_at, source: board.diem.source, diem: board.diem, note: 'counts only: supply and staked DIEM on Base, never a price' });
  }
  if (p === '/api/antseed') {
    return json({ fetched_at: board.antseed.fetched_at ?? fetched_at, source: board.antseed.source, antseed: board.antseed });
  }
  if (p === '/api/health') {
    return json({
      fetched_at,
      sources: SOURCES,
      errors: board.errors,
      counts: board.counts,
      diem: board.diem.unavailable ? 'unavailable' : 'ok',
      antseed: board.antseed.ok ? 'ok' : 'unavailable',
      cache_seconds: board.cache_seconds,
    });
  }
  if (p === '/api/board') {
    // everything the page needs in one call
    const day = utcDay();
    const snaps = await loadSnapshots(env, 60);
    const today = snaps.find((s) => s.day === day) ?? null;
    const earlier = snaps.filter((s) => s.day < day);
    const prev = earlier.length ? earlier[earlier.length - 1] : null;
    const curSnap = today ?? makeSnapshot(board, day);
    return json({
      fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      counts: board.counts,
      errors: board.errors,
      diem: board.diem,
      antseed: board.antseed,
      rows: board.rows,
      cheapest: board.cheapest,
      changes: diffSnapshots(prev, curSnap),
      changes_against: prev?.day ?? null,
      snapshot_days: snaps.map((s) => s.day),
    });
  }
  return json({ error: 'no such endpoint', fetched_at, endpoints: ['/api/prices', '/api/model?slug=', '/api/changes', '/api/cheapest', '/api/history?slug=', '/api/diem', '/api/antseed', '/api/board', '/api/health', '/api/prices.csv'] }, 404);
}

// A tool the guard can sell on this app (POST /tool, guard-only). Not priced here: tool.json does that.
export const tools = {
  /** args: { slug: 'gemini-4-carbon' | 'google/gemini-4-carbon' } -> that model's prices on every source + cheapest + gap. */
  model_price: async (args, env) => {
    const slug = typeof args?.slug === 'string' ? args.slug.trim() : '';
    if (!slug || slug.length > 120) throw new Error('slug is required (e.g. gemini-4-carbon)');
    const board = await getBoard(env);
    const row = findRow(board.rows, slug);
    if (!row) throw new Error(`no model matches ${slug}`);
    return {
      fetched_at: board.fetched_at,
      source: SOURCES,
      blend_basis: BLEND_BASIS,
      model: row,
      diem: board.diem,
    };
  },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === '/api/prices.csv') {
        const board = await getBoard(env);
        await storeDailySnapshot(env, board);
        return new Response(boardCsv(board), { headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'public, max-age=300', 'content-disposition': 'inline; filename="price-board.csv"' } });
      }
      if (p.startsWith('/api/')) {
        // any request (page or API) is the first request of the UTC day: store today's snapshot once
        const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
        await storeDailySnapshot(env, board);
        return await handleApi(request, env, url, board);
      }

      // page and anything else static is served by the assets binding; the first hit of the day also stores the snapshot
      const board = await getBoard(env, { fresh: url.searchParams.get('fresh') === '1' });
      const snap = await storeDailySnapshot(env, board);
      if (env?.ASSETS) {
        const res = await env.ASSETS.fetch(request);
        if (res.status !== 404 || p === '/') return res;
      }
      if (p === '/' || p === '/index.html') {
        return new Response('price board: public/index.html is not deployed', { status: 404 });
      }
      return json({ error: 'not found', path: p, snapshot: snap }, 404);
    } catch (e) {
      console.error('board failed', e);
      return json({ error: 'board failed', fetched_at: nowIso() }, 500);
    }
  },
};
