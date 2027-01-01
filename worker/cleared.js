// v46: cleared volume next to AntSeed asks — GET /api/cleared, MCP tool cleared_volume and the
// "Cleared" lines on /venues, /prices and /finding.
//
// Asked for on X by @AeroAntHQ: "an ask isn't a fill, would be cool to see cleared volume next to
// the asks on your board".
//
// What this is: AntSeed's asks (a seller's advertised price, from /api/v1/prices) sit beside what
// buyers actually SETTLED on AntSeed. Two reads from antseedstats.com (CC BY 4.0):
//   - network totals: /api/v1/network/summary — already fetched for the board's antseed block
//     (windows.24h/7d/30d settled_usd + settles + buyers + sellers, paid_usage_24h.models,
//     run_rate.week_over_week_pct);
//   - per-model cleared volume: /api/v1/models?sort=revenue&period=24h&limit=200 — usage_period is
//     the 24h rolling window for that model (settled_usd, tokens, buyers), next to the model's
//     min ask (min_input_usd_per_m / min_output_usd_per_m) and seller count.
//
// SEMANTICS (from antseedstats' own glossary): per-model usage comes ONLY from settlements whose
// buyers share the per-model split on-chain (opt-in), so it is a LOWER BOUND on real usage, and
// the models table counts organic providers only; the network totals come from network/summary.
//
// A failed read is unavailable: every number null, never 0.

import { num, round, normalizeId, compactKey, prefixMatch } from './lib.js';

export const CLEARED_MODELS_URL = 'https://antseedstats.com/api/v1/models?sort=revenue&period=24h&limit=200';
export const CLEARED_SOURCE = 'antseedstats.com/api/v1/models?sort=revenue&period=24h&limit=200 (CC BY 4.0, antseedstats.com)';
export const CLEARED_NOTE =
  'An ask is a listing, not a sale. Cleared = what buyers actually settled on AntSeed; per-model figures are a lower bound (buyers opt in to sharing the per-model split on-chain).';
export const CLEARED_PERIOD = '24h';
export const CLEARED_MAX_MODELS = 25;
export const CLEARED_UNAVAILABLE = 'Cleared volume unavailable: antseedstats.com/api/v1/models did not answer (no settled figures are shown, never zero).';

const int = (v) => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};
const usd = (v) => {
  const n = num(v);
  return n === null ? null : round(n, 2);
};
const commas = (s) => String(s).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** 28967 -> '28,967'; null/NaN -> null (never '0'). */
export const fmtInt = (v) => {
  const n = num(v);
  return n === null ? null : commas(Math.round(n));
};
/** 27989.1 -> '$27,989'; null/NaN -> null (never '$0'). */
export const fmtUsdWhole = (v) => {
  const n = num(v);
  return n === null ? null : `$${commas(Math.round(n))}`;
};

/** antseedstats.com /api/v1/models?sort=revenue&period=24h&limit=200 -> the per-model cleared
 *  volume read. `usage_period` is the chosen rolling window (24h). Numbers arrive as strings
 *  ("5624.76") and are parsed; a missing number stays null, never 0. A response with no models
 *  array is ok:false with an error and an empty list, never "0 models settled". */
export function parseAntSeedModels(json) {
  const d = json?.data ?? null;
  const raw = Array.isArray(d?.models) ? d.models : null;
  const meta = json?.meta ?? {};
  const base = {
    as_of_block: int(meta.as_of_block),
    as_of_ts: int(meta.as_of_ts),
    generated_at: int(meta.generated_at),
    period: CLEARED_PERIOD,
  };
  if (!raw) {
    return { ok: false, error: 'no models list in the response', models: [], total: null, top_today: null, ...base };
  }
  const models = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const model = String(m.model ?? '').trim();
    if (!model) continue;
    const up = m.usage_period && typeof m.usage_period === 'object' ? m.usage_period : null;
    const cleared = {
      settled_usd: usd(up?.settled_usd),
      tokens: int(up?.tokens),
      buyers: int(up?.buyers),
    };
    const row = {
      model,
      display: String(m.display ?? model),
      sellers: int(m.sellers),
      min_input_usd_per_m: num(m.min_input_usd_per_m),
      min_output_usd_per_m: num(m.min_output_usd_per_m),
      max_input_usd_per_m: num(m.max_input_usd_per_m),
      max_output_usd_per_m: num(m.max_output_usd_per_m),
      cleared_24h: cleared,
    };
    models.push(row);
  }
  const total = int(d?.total);
  const top = d?.top_today && typeof d.top_today === 'object'
    ? {
      sales: Array.isArray(d.top_today.sales)
        ? d.top_today.sales.map((s) => ({ model: String(s?.model ?? ''), display: String(s?.display ?? s?.model ?? ''), settled_usd: usd(s?.settled_usd), buyers: int(s?.buyers) }))
        : [],
      free: Array.isArray(d.top_today.free)
        ? d.top_today.free.map((s) => ({ model: String(s?.model ?? ''), display: String(s?.display ?? s?.model ?? ''), free_tokens: int(s?.free_tokens), buyers: int(s?.buyers) }))
        : [],
    }
    : null;
  if (models.length === 0) {
    return { ok: false, error: 'the models list was empty', models: [], total, top_today: top, ...base };
  }
  return { ok: true, error: null, models, total: total === null ? models.length : total, top_today: top, ...base };
}

/** Sort key: cleared settled USD in the 24h window, richest first; a model with no figure last. */
const byCleared = (a, b) => {
  const x = a?.cleared_24h?.settled_usd;
  const y = b?.cleared_24h?.settled_usd;
  if (x === null || x === undefined) {
    if (y === null || y === undefined) return String(a?.model ?? '').localeCompare(String(b?.model ?? ''));
    return 1;
  }
  if (y === null || y === undefined) return -1;
  return y - x || String(a?.model ?? '').localeCompare(String(b?.model ?? ''));
};

/** The board slug for an AntSeed model id, or null: an exact compact-key match first, then the
 *  vendor-prefix match the board's own matcher uses (openai-gpt-62-sol -> gpt-62-sol). */
export function makeSlugMatcher(boardRows) {
  const exact = new Map();
  const list = [];
  for (const r of Array.isArray(boardRows) ? boardRows : []) {
    const slug = r?.slug ?? r?.s ?? null;
    if (!slug) continue;
    const key = r?.k ?? compactKey(slug);
    if (!exact.has(key)) exact.set(key, slug);
    list.push([key, slug]);
  }
  return (modelId) => {
    const { slug } = normalizeId(modelId);
    const k = compactKey(slug);
    if (!k) return null;
    if (exact.has(k)) return exact.get(k);
    for (const [key, s] of list) if (prefixMatch(k, key)) return s;
    return null;
  };
}

const nullCleared = () => ({
  settled_24h_usd: null,
  settled_7d_usd: null,
  settled_30d_usd: null,
  settles_24h: null,
  buyers_24h: null,
  sellers_24h: null,
  models_paid_24h: null,
  models_paid_share_pct: null,
  week_over_week_pct: null,
});

/** Build the GET /api/cleared payload from one board read (no upstream fetch here).
 *  - asks: the existing AntSeed prices read (listings_read, models, sellers);
 *  - cleared: network totals from antseedstats.com /api/v1/network/summary (the board's antseed
 *    block), with models_paid_share_pct = models_paid_24h / models_listed * 100 (1 dp);
 *  - models: top models by cleared settled USD in the 24h window (or the one `slug` asked for),
 *    each with its min ask beside its cleared volume.
 *  Any failed part makes ok:false with an error, and every figure from it is null, never 0. */
export function clearedPayload(board = {}, { fetchedAt = null, n = CLEARED_MAX_MODELS, slug = null } = {}) {
  const as = board?.antseed ?? null;
  const asOk = as?.ok === true;
  const summary = asOk && as?.summary && typeof as.summary === 'object' ? as.summary : null;
  const cm = board?.cleared_models && typeof board.cleared_models === 'object' ? board.cleared_models : null;
  const modelsOk = cm?.ok === true;
  const ok = asOk && !!summary && modelsOk;
  const error = ok
    ? null
    : (!asOk
      ? (as?.error ?? 'antseedstats.com/api/v1/prices did not answer')
      : (!summary
        ? (as?.summary_error ?? 'antseedstats.com/api/v1/network/summary did not answer')
        : (cm?.error ?? as?.cleared_models_error ?? 'antseedstats.com/api/v1/models did not answer')));

  const asks = asOk
    ? {
      listings: int(as.listings_read),
      models_listed: int(as.models),
      sellers: int(summary?.sellers ?? as.sellers),
    }
    : { listings: null, models_listed: null, sellers: null };

  let cleared = nullCleared();
  if (summary) {
    const paid = int(summary.models_paid_24h);
    const listed = asks.models_listed;
    cleared = {
      settled_24h_usd: usd(summary.settled_24h_usd),
      settled_7d_usd: usd(summary.settled_7d_usd),
      settled_30d_usd: usd(summary.settled_30d_usd),
      settles_24h: int(summary.settles_24h),
      buyers_24h: int(summary.buyers_24h),
      sellers_24h: int(summary.sellers_24h),
      models_paid_24h: paid,
      models_paid_share_pct: paid !== null && listed !== null && listed > 0 ? round((paid / listed) * 100, 1) : null,
      week_over_week_pct: summary.week_over_week_pct === null || summary.week_over_week_pct === undefined ? null : round(Number(summary.week_over_week_pct), 2),
    };
  }

  const matcher = makeSlugMatcher(board?.rows ?? []);
  const all = modelsOk ? [...cm.models].sort(byCleared) : [];
  const wanted = slug === null || slug === undefined || String(slug).trim() === '' ? null : String(slug).trim();
  const picked = wanted
    ? all.filter((m) => {
      const boardSlug = matcher(m.model);
      const k = compactKey(wanted);
      const mk = compactKey(normalizeId(m.model).slug);
      return (boardSlug && boardSlug === wanted) || m.model === wanted || mk === k || prefixMatch(k, mk);
    })
    : all.slice(0, Math.max(1, Math.min(CLEARED_MAX_MODELS, Math.round(Number(n) || CLEARED_MAX_MODELS))));

  const models = picked.map((m) => ({
    model: m.model,
    display: m.display,
    slug: matcher(m.model),
    sellers: m.sellers,
    ask: { input_usd_per_m: m.min_input_usd_per_m, output_usd_per_m: m.min_output_usd_per_m },
    cleared_24h: { settled_usd: m.cleared_24h?.settled_usd ?? null, tokens: m.cleared_24h?.tokens ?? null, buyers: m.cleared_24h?.buyers ?? null },
  }));

  return {
    fetched_at: fetchedAt ?? as?.fetched_at ?? null,
    source: { url: CLEARED_MODELS_URL, license: 'CC BY 4.0, antseedstats.com', totals: 'antseedstats.com/api/v1/network/summary' },
    ok,
    error,
    period: CLEARED_PERIOD,
    as_of_ts: cm?.as_of_ts ?? null,
    as_of_block: cm?.as_of_block ?? null,
    asks,
    cleared,
    models,
    models_total: modelsOk ? cm.models.length : null,
    slug: wanted,
    note: CLEARED_NOTE,
  };
}

/** The /venues "Cleared" sentence, from the live payload. Every figure is read from it; an
 *  unavailable read says so, never $0. */
export function clearedSentence(payload) {
  if (!payload || payload.ok !== true) return CLEARED_UNAVAILABLE;
  const c = payload.cleared ?? {};
  const settled = fmtUsdWhole(c.settled_24h_usd);
  if (settled === null) return CLEARED_UNAVAILABLE;
  const bits = [];
  if (c.settles_24h !== null && c.settles_24h !== undefined) bits.push(`${fmtInt(c.settles_24h)} settlements`);
  if (c.buyers_24h !== null && c.buyers_24h !== undefined) bits.push(`${fmtInt(c.buyers_24h)} buyers`);
  const detail = bits.length ? ` (${bits.join(', ')})` : '';
  const paid = fmtInt(c.models_paid_24h);
  const listed = fmtInt(payload.asks?.models_listed);
  const modelsTxt = paid !== null && listed !== null ? `; ${paid} of ${listed} listed models had any paid request in 24h` : (paid !== null ? `; ${paid} listed models had any paid request in 24h` : '');
  return `An ask is a listing, not a sale: buyers settled ${settled} on AntSeed in the last 24h${detail}${modelsTxt}. Per-model cleared volume is a lower bound (buyers opt in). Source: antseedstats.com.`;
}

/** The short /finding line: the cleared 24h total and the models-with-paid-requests count. */
export function findingClearedLine(payload) {
  if (!payload || payload.ok !== true) return 'Cleared volume (AntSeed, last 24h): unavailable on this read.';
  const settled = fmtUsdWhole(payload.cleared?.settled_24h_usd);
  if (settled === null) return 'Cleared volume (AntSeed, last 24h): unavailable on this read.';
  const paid = fmtInt(payload.cleared?.models_paid_24h);
  const listed = fmtInt(payload.asks?.models_listed);
  const modelsTxt = paid !== null
    ? (listed !== null ? `${paid} of ${listed} listed models had a paid request` : `${paid} listed models had a paid request`)
    : null;
  return `Cleared on AntSeed in the last 24h: ${settled} settled${modelsTxt ? `; ${modelsTxt}` : ''} — an ask is a listing, not a sale; per-model cleared is a lower bound (buyers opt in).`;
}

/** Parse the MCP cleared_volume `n` argument: optional, integer 1..25, default 10.
 *  Returns { value } or { err }. */
export function parseClearedN(raw, dflt = 10) {
  if (raw === undefined || raw === null || raw === '') return { value: dflt };
  const n = num(raw);
  if (n === null || !Number.isInteger(n) || n < 1 || n > CLEARED_MAX_MODELS) {
    return { err: `n must be an integer 1..${CLEARED_MAX_MODELS} (default ${dflt})`, extra: { supported: { n: `1..${CLEARED_MAX_MODELS}`, default: dflt } } };
  }
  return { value: n };
}
