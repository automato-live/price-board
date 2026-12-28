// worker/lib.js — pure logic for the price board: id normalization, source parsing,
// model matching, price gaps, cheapest list and snapshot diffs.
// No network, no env: imported by worker/index.js and by test/lib.test.mjs.
//
// Units: every price here is USD per 1 million tokens.
//   Venice     GET https://api.venice.ai/api/v1/models
//              data[].model_spec.pricing.{input,output,cache_input}.usd  (already per 1M)
//   OpenRouter GET https://openrouter.ai/api/v1/models
//              data[].pricing.{prompt,completion,input_cache_read}      (per token, x1e6)
//   AntSeed    GET https://antseedstats.com/api/v1/prices?trusted=true  (CC BY 4.0, antseedstats.com)
//              data.listings[].{model,input_usd_per_m,output_usd_per_m,seller_name,trusted,free}
//   DIEM       Base ERC-20 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024
//              totalSupply() 0x18160ddd, totalStaked() 0x817b1cd2   (supply/staked counts only)

export const URLS = {
  venice: 'https://api.venice.ai/api/v1/models',
  openrouter: 'https://openrouter.ai/api/v1/models',
  antseedPrices: 'https://antseedstats.com/api/v1/prices?trusted=true&limit=1000',
  antseedSummary: 'https://antseedstats.com/api/v1/network/summary',
};

export const DIEM = {
  contract: '0xF4d97F2da56e8c3098f3a8D538DB630A2606a024',
  chain: 'Base',
  supplySelector: '0x18160ddd', // totalSupply()
  stakedSelector: '0x817b1cd2', // totalStaked()
  rpcs: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://base.llamarpc.com'],
};

// The one stated assumption behind "cheaper place": one blended price per source.
export const BLEND = { input: 0.75, output: 0.25 };
export const BLEND_BASIS = 'blended = 0.75 x input + 0.25 x output, USD per 1M tokens';

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
const round = (n, d = 4) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const positive = (n) => (n !== null && n > 0 ? n : null);

/** Strip a vendor prefix (before the last '/'), lowercase, split off a ':variant' suffix,
 *  turn dots/underscores/spaces into dashes. Returns { slug, variant }. */
export function normalizeId(id) {
  let s = String(id ?? '').trim().toLowerCase();
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1);
  const colon = s.indexOf(':');
  const variant = colon >= 0 ? s.slice(colon + 1) : '';
  if (colon >= 0) s = s.slice(0, colon);
  s = s.replace(/[\s._]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return { slug: s, variant };
}

/** Compact match key: letters and digits only, so 'qwen-4-max' and 'qwen4-max' agree,
 *  and 'claude-opus-5-6' and 'claude-opus-5.6' agree. */
export const compactKey = (slug) => String(slug ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** A vendor prefix some lists leave in the model id: 'z-ai-glm-5-3' vs 'z-ai/glm-5.3' (prefix stripped),
 *  'openai-gpt-6-astra' vs 'openai/gpt-6-astra'. Prefix is letters only, so 'gpt-6-astra' never eats 'sol'.
 *  Venice's 'e2ee-…' ids are a separate (priced differently) product and never prefix-match. */
const VENDOR_PREFIX = /^[a-z]{2,12}$/;
const isPrivacyVariant = (slug) => /^(e2ee-|e2ee$)/.test(slug) || slug.includes('-e2ee-');

/** Is `short` a vendor-prefixed form of `long` (or the other way)? */
export function prefixMatch(aKey, bKey) {
  if (!aKey || !bKey) return false;
  const [short, long] = aKey.length <= bKey.length ? [aKey, bKey] : [bKey, aKey];
  if (short === long) return true;
  if (short.length < 4) return false;
  if (!long.endsWith(short)) return false;
  const prefix = long.slice(0, long.length - short.length);
  return VENDOR_PREFIX.test(prefix);
}

/** Index a parsed source list by compact key, and keep the list for prefix matching. */
export function makeIndex(list) {
  const exact = new Map();
  for (const m of list ?? []) {
    const arr = exact.get(m.key) ?? [];
    arr.push(m);
    exact.set(m.key, arr);
  }
  return { exact, list: list ?? [] };
}

/** Find the same model in an index: exact compact key first, then a vendor-prefix match.
 *  `variantless(c)` picks among several candidates (e.g. OpenRouter ':free' vs base). */
export function findMatch(index, key, slug, variantless) {
  const pick = (cands) => (variantless ? variantless(cands) : cands[0]);
  const exact = index.exact.get(key);
  if (exact && exact.length) {
    const item = pick(exact);
    return item ? { item, how: 'exact' } : null;
  }
  const privacy = isPrivacyVariant(String(slug ?? ''));
  const hits = [];
  for (const m of index.list) {
    if (privacy !== isPrivacyVariant(m.slug)) continue;
    if (prefixMatch(key, m.key)) hits.push(m);
  }
  if (!hits.length) return null;
  // most specific first: the candidate sharing the most characters with the key, then the base id
  hits.sort((a, b) => {
    const shared = (x) => {
      let n = 0;
      const lo = Math.min(x.key.length, key.length);
      for (let i = 1; i <= lo; i++) if (x.key[x.key.length - i] === key[key.length - i]) n = i; else break;
      return n;
    };
    return shared(b) - shared(a) || (a.variant ? 1 : 0) - (b.variant ? 1 : 0) || String(a.id).localeCompare(String(b.id));
  });
  const item = pick(hits);
  return item ? { item, how: 'prefix' } : null;
}

/** One blended USD-per-1M price for a source: 0.75 x input + 0.25 x output.
 *  A source that lists only one side uses that side for both (its blend is the price it lists). */
export function blend(input, output) {
  if (input === null && output === null) return null;
  const i = input ?? output ?? 0;
  const o = output ?? input ?? 0;
  return i * BLEND.input + o * BLEND.output;
}

/** Venice's public model list -> priced text models. Defensive about the pricing shape:
 *  seen pricing.input.usd, but also accepts pricing.input as a number or pricing.prompt. */
export function parseVenice(json) {
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
  const out = [];
  for (const m of list) {
    const id = m?.id;
    if (!id) continue;
    const type = m?.type ?? m?.model_spec?.type ?? null;
    if (type && String(type).toLowerCase() !== 'text') continue;
    const p = m?.model_spec?.pricing ?? m?.pricing ?? null;
    const input = num(p?.input?.usd ?? p?.input ?? p?.prompt ?? p?.input_usd_per_m);
    const output = num(p?.output?.usd ?? p?.output ?? p?.completion ?? p?.output_usd_per_m);
    const cache = num(p?.cache_input?.usd ?? p?.cache_input ?? p?.input_cache_read ?? p?.cache_read);
    if (input === null && output === null) continue; // no token price: not a priced text model
    const { slug, variant } = normalizeId(id);
    if (variant) continue;
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      name: String(m?.model_spec?.name ?? m?.name ?? id),
      input,
      output,
      cache,
      context: num(m?.context_length ?? m?.model_spec?.availableContextTokens),
      offline: m?.model_spec?.offline === true,
    });
  }
  return out;
}

/** OpenRouter's public model list -> priced models. Pricing is per token: x1e6.
 *  ':variant' ids (':free', ':tee', ':extended', ...) are kept but flagged so matching
 *  prefers the base listing. */
export function parseOpenRouter(json) {
  const list = Array.isArray(json?.data) ? json.data : [];
  const out = [];
  for (const m of list) {
    const id = m?.id;
    if (!id) continue;
    const { slug, variant } = normalizeId(id);
    const per = (x) => {
      const n = num(x);
      return n === null ? null : n * 1e6;
    };
    const input = per(m?.pricing?.prompt);
    const output = per(m?.pricing?.completion);
    const cache = per(m?.pricing?.input_cache_read);
    if (input === null && output === null) continue;
    out.push({
      id: String(id),
      slug,
      key: compactKey(slug),
      variant: variant || '',
      name: String(m?.name ?? id),
      input,
      output,
      cache,
      context: num(m?.context_length),
    });
  }
  return out;
}

/** AntSeed listings (from antseedstats, already filtered to trusted sellers) -> cheapest offer per model. */
export function parseAntSeed(listings) {
  const byKey = new Map();
  for (const l of Array.isArray(listings) ? listings : []) {
    if (!l || l.live === false) continue;
    if (l.trusted === false) continue;
    const input = num(l.input_usd_per_m);
    const output = num(l.output_usd_per_m);
    if (input === null || output === null) continue; // per-image / per-second offers: no token price
    const { slug } = normalizeId(l.model ?? l.model_display);
    if (!slug) continue;
    const key = compactKey(slug);
    const b = blend(input, output);
    const offer = {
      seller: l.seller_name ?? l.seller ?? 'unknown',
      input,
      output,
      blend: b,
      free: l.free === true || (input === 0 && output === 0),
      reputation: num(l.reputation),
      health: l.health ?? null,
    };
    const cur = byKey.get(key) ?? { key, slug, listings: 0, sellers: new Set(), input: null, output: null, blend: null, seller: null, free: false, cheapest: null, minInput: null, minOutput: null };
    cur.listings += 1;
    cur.sellers.add(l.seller ?? offer.seller);
    if (cur.minInput === null || input < cur.minInput) cur.minInput = input;
    if (cur.minOutput === null || output < cur.minOutput) cur.minOutput = output;
    if (cur.cheapest === null || b < cur.cheapest.blend) cur.cheapest = offer;
    byKey.set(key, cur);
  }
  const out = new Map();
  for (const [key, v] of byKey) {
    out.set(key, {
      key: v.key,
      slug: v.slug,
      listings: v.listings,
      sellers: v.sellers.size,
      input: v.cheapest.input,
      output: v.cheapest.output,
      blend: v.cheapest.blend,
      seller: v.cheapest.seller,
      free: v.cheapest.free,
      health: v.cheapest.health,
      minInput: v.minInput,
      minOutput: v.minOutput,
    });
  }
  return out;
}

/** Pick the OpenRouter listing to compare against: the base id first, then one whose slug matches exactly. */
function pickOpenRouter(cands, veniceSlug) {
  const base = cands.filter((c) => c.variant === '');
  if (!base.length) return null;
  const exact = base.find((c) => c.slug === veniceSlug);
  if (exact) return exact;
  base.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return base[0];
}

const srcEntry = (m) =>
  m ? { id: m.id, input: round(m.input), output: round(m.output), cache: round(m.cache), blend: round(m.blend) } : null;

/** Join Venice, OpenRouter and AntSeed on the compact key (exact first, then a vendor-prefix match).
 *  Rows cover every priced Venice text model; `matched` is true when OpenRouter or AntSeed lists it. */
export function buildRows(venice, openrouter, antseed) {
  const orIndex = makeIndex(openrouter);
  const asMap = antseed instanceof Map ? antseed : new Map();
  const asIndex = makeIndex([...asMap.values()]);
  const rows = [];
  for (const v of venice ?? []) {
    const orHit = findMatch(orIndex, v.key, v.slug, (cands) => pickOpenRouter(cands, v.slug));
    const asHit = findMatch(asIndex, v.key, v.slug);
    const or = orHit ? orHit.item : null;
    const as = asHit ? asHit.item : null;
    const vEntry = srcEntry({ ...v, blend: blend(v.input, v.output) });
    const oEntry = or ? srcEntry({ ...or, blend: blend(or.input, or.output) }) : null;
    const aEntry = as
      ? { input: round(as.input), output: round(as.output), blend: round(as.blend), seller: as.seller, sellers: as.sellers, listings: as.listings, free: as.free, health: as.health }
      : null;
    const offers = [];
    if (vEntry && vEntry.blend !== null) offers.push({ source: 'venice', blend: vEntry.blend });
    if (oEntry && oEntry.blend !== null) offers.push({ source: 'openrouter', blend: oEntry.blend });
    if (aEntry && aEntry.blend !== null) offers.push({ source: 'antseed', blend: aEntry.blend });
    offers.sort((x, y) => x.blend - y.blend);
    const cheapest = offers[0] ?? null;
    const priciest = offers.length > 1 ? offers[offers.length - 1] : null;
    const gap_pct = cheapest && priciest && priciest.blend > 0 ? round(((priciest.blend - cheapest.blend) / priciest.blend) * 100, 1) : null;
    let vs_openrouter = null;
    if (vEntry && oEntry && vEntry.blend !== null && oEntry.blend !== null) {
      const cheaper = vEntry.blend <= oEntry.blend ? 'venice' : 'openrouter';
      const hi = Math.max(vEntry.blend, oEntry.blend);
      const lo = Math.min(vEntry.blend, oEntry.blend);
      vs_openrouter = { cheaper, gap_pct: hi > 0 ? round(((hi - lo) / hi) * 100, 1) : null, venice_blend: vEntry.blend, openrouter_blend: oEntry.blend };
    }
    rows.push({
      slug: v.slug,
      key: v.key,
      name: v.name,
      matched: Boolean(or || as),
      venice: vEntry,
      openrouter: oEntry,
      antseed: aEntry,
      cheapest,
      priciest,
      gap_pct,
      vs_openrouter,
      context: v.context ?? null,
      offline: v.offline === true,
    });
  }
  rows.sort((a, b) => a.slug.localeCompare(b.slug));
  return rows;
}

/** "Cheapest to run": matched models ranked by the cheapest blended price any listed source offers. */
export function cheapestList(rows, n = 20) {
  return (rows ?? [])
    .filter((r) => r.matched && r.cheapest && r.cheapest.blend !== null)
    .sort((a, b) => a.cheapest.blend - b.cheapest.blend || a.slug.localeCompare(b.slug))
    .slice(0, n)
    .map((r, i) => ({
      rank: i + 1,
      slug: r.slug,
      name: r.name,
      source: r.cheapest.source,
      input: r.cheapest.source === 'venice' ? r.venice.input : r.cheapest.source === 'openrouter' ? r.openrouter.input : r.antseed.input,
      output: r.cheapest.source === 'venice' ? r.venice.output : r.cheapest.source === 'openrouter' ? r.openrouter.output : r.antseed.output,
      blend: r.cheapest.blend,
      venice: r.venice ? { input: r.venice.input, output: r.venice.output } : null,
      openrouter: r.openrouter ? { input: r.openrouter.input, output: r.openrouter.output } : null,
      antseed: r.antseed ? { input: r.antseed.input, output: r.antseed.output, seller: r.antseed.seller } : null,
    }));
}

/** Compact snapshot stored once per UTC day in D1: small keys, only what a diff or a history chart needs. */
export function makeSnapshot(board, day) {
  return {
    day,
    fetched_at: board.fetched_at,
    rows: (board.rows ?? []).map((r) => ({
      k: r.key,
      s: r.slug,
      v: r.venice ? [r.venice.input, r.venice.output] : null,
      o: r.openrouter ? [r.openrouter.input, r.openrouter.output] : null,
      a: r.antseed ? [r.antseed.input, r.antseed.output] : null,
    })),
    diem: board.diem && !board.diem.unavailable ? { supply: board.diem.supply, staked: board.diem.staked, share_pct: board.diem.share_pct } : null,
    antseed: board.antseed?.ok ? { sellers: board.antseed.sellers ?? null, settled_24h_usd: board.antseed.settled_24h_usd ?? null, models: board.antseed.models_matched ?? null } : null,
    counts: board.counts ?? null,
  };
}

const pairOf = (arr) => (Array.isArray(arr) && arr.length === 2 ? { input: arr[0], output: arr[1] } : null);

/** Diff two snapshots (prev earlier UTC day, cur later): price moves per source, models added/removed, DIEM counts. */
export function diffSnapshots(prev, cur) {
  const empty = { prices: [], added: [], removed: [], diem: null, antseed: null, counts: null };
  if (!cur) return empty;
  const curRows = cur.rows ?? [];
  if (!prev) {
    return { ...empty, added: curRows.filter((r) => r.o || r.a).map((r) => r.s), note: 'no earlier snapshot stored yet' };
  }
  const prevByKey = new Map((prev.rows ?? []).map((r) => [r.k, r]));
  const curKeys = new Set(curRows.map((r) => r.k));
  const prices = [];
  const added = [];
  const removed = [];
  for (const r of curRows) {
    const p = prevByKey.get(r.k);
    if (!p) {
      if (r.o || r.a) added.push(r.s);
      continue;
    }
    for (const [src, pk, ck] of [['venice', 'v', 'v'], ['openrouter', 'o', 'o'], ['antseed', 'a', 'a']]) {
      const a = pairOf(p[pk]);
      const b = pairOf(r[ck]);
      if (!a && b) {
        if (src !== 'venice') added.push(`${r.s} (${src})`);
        continue;
      }
      if (a && !b) {
        if (src !== 'venice') removed.push(`${r.s} (${src})`);
        continue;
      }
      if (!a || !b) continue;
      for (const field of ['input', 'output']) {
        const from = a[field];
        const to = b[field];
        if (from === to) continue;
        if (from === null || to === null) continue;
        const pct = from > 0 ? round(((to - from) / from) * 100, 1) : null;
        prices.push({ slug: r.s, source: src, field, from, to, pct, dir: to > from ? 'up' : 'down' });
      }
    }
  }
  for (const p of prev.rows ?? []) {
    if (!curKeys.has(p.k) && (p.o || p.a)) removed.push(p.s);
  }
  let diem = null;
  if (prev.diem && cur.diem) {
    diem = {
      supply_from: prev.diem.supply, supply_to: cur.diem.supply, supply_delta: round(cur.diem.supply - prev.diem.supply, 2),
      staked_from: prev.diem.staked, staked_to: cur.diem.staked, staked_delta: round(cur.diem.staked - prev.diem.staked, 2),
      share_pct_from: prev.diem.share_pct, share_pct_to: cur.diem.share_pct,
    };
  }
  let antseed = null;
  if (prev.antseed && cur.antseed) {
    antseed = {
      sellers_from: prev.antseed.sellers, sellers_to: cur.antseed.sellers,
      sellers_delta: prev.antseed.sellers !== null && cur.antseed.sellers !== null ? cur.antseed.sellers - prev.antseed.sellers : null,
      models_from: prev.antseed.models, models_to: cur.antseed.models,
    };
  }
  prices.sort((a, b) => Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0) || a.slug.localeCompare(b.slug));
  added.sort();
  removed.sort();
  return { prices, added, removed, diem, antseed, counts: cur.counts ?? null, against_day: prev.day ?? null };
}

/** Price series for one model from stored snapshots, oldest first. */
export function historyFor(snapshots, slugOrKey) {
  const wanted = String(slugOrKey ?? '').toLowerCase();
  const key = compactKey(normalizeId(wanted).slug || wanted);
  const days = [];
  for (const snap of snapshots ?? []) {
    const row = (snap.rows ?? []).find((r) => r.k === key || r.s === wanted);
    if (!row) continue;
    const v = pairOf(row.v);
    const o = pairOf(row.o);
    const a = pairOf(row.a);
    days.push({
      day: snap.day,
      venice: v ? { input: v.input, output: v.output, blend: round(blend(v.input, v.output)) } : null,
      openrouter: o ? { input: o.input, output: o.output, blend: round(blend(o.input, o.output)) } : null,
      antseed: a ? { input: a.input, output: a.output, blend: round(blend(a.input, a.output)) } : null,
    });
  }
  days.sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0));
  const found = (snapshots ?? []).find((s) => (s.rows ?? []).some((r) => r.k === key || r.s === wanted));
  return { slug: found?.rows.find((r) => r.k === key || r.s === wanted)?.s ?? wanted, days };
}

/** Resolve a loose query (compact key, venice id, openrouter id) to a board row. */
export function findRow(rows, slug) {
  const q = String(slug ?? '').trim().toLowerCase();
  if (!q) return null;
  const key = compactKey(normalizeId(q).slug || q);
  return (
    (rows ?? []).find((r) => r.slug === q || r.venice?.id?.toLowerCase() === q || r.openrouter?.id?.toLowerCase() === q) ??
    (rows ?? []).find((r) => r.key === key) ??
    null
  );
}

/** DIEM eth_call results -> counts. Never a zero on a bad read: null means unavailable. */
export function parseDiem(supplyHex, stakedHex) {
  const hex = (h) => (typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? BigInt(h) : null);
  const s = hex(supplyHex);
  const k = hex(stakedHex);
  if (s === null || k === null || s <= 0n) return null;
  const supply = Number(s) / 1e18;
  const staked = Number(k) / 1e18;
  if (!(supply > 0) || !(staked >= 0)) return null;
  return { supply: round(supply, 2), staked: round(staked, 2), share_pct: round((staked / supply) * 100, 2) };
}

export const _internals = { num, round, blend, pickOpenRouter };
