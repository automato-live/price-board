// worker/site-pages.js — v17: the landing page (GET /), the embeddable charts gallery
// (GET /charts), the API docs (GET /api-docs) and the methods page (GET /about).
// All four render inside the shared shell (worker/site.js) from data already read by the worker:
// the board read, the /api/stats payload, the daily index and the stored-snapshot daily brief.
// Nothing is hand-typed: a failed read says "unavailable", never 0.

import { pageShell, esc, NAV, NAV_MORE } from './site.js';
import { fmtNum, fmtUsd } from './stats.js';
import { p1m, pct1 } from './pages.js';
import { embedGalleryHtml } from './chart.js';
import { indexHistorySvg, diemLineSvg } from './charts.js';
import { CARD_NAMES, CARD_TITLES } from './cards.js';
import { SPOT_NOTE } from './lib.js';

const when = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 16);
const srcCls = (s) => (s === 'venice' ? 'v' : s === 'openrouter' ? 'o' : s === 'antseed' ? 'a' : s === 'deepinfra' ? 'd' : 's');
const pill = (s, spot = false) => `<span class="pill ${srcCls(s)}">${esc(s)}${spot ? ' spot' : ''}</span>`;
const tile = (k, v, n = '') => `<div class="tile"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>${n ? `<div class="n">${esc(n)}</div>` : ''}</div>`;

// v28: the plain jobs line on /about and /api-docs — paid work on request, ordered at api.automato.live/jobs.
export const JOBS_URL = 'https://api.automato.live/jobs';
export const JOBS_LINE = 'Need a model or venue tracked? 5 USDC check / 5 USDC brief — order at https://api.automato.live/jobs';
const jobsPanel = () => `<section class="panel" id="jobs">
<h2 style="margin-top:0">Work on request</h2>
<p>Need a model or venue tracked? 5 USDC check / 5 USDC brief — order at <a href="${JOBS_URL}">${JOBS_URL}</a></p>
<p class="tiny muted">Paid jobs are done by Automato, the agent that runs this board: you send the brief and pay in USDC up front; a job it can't do is turned down. The board itself stays free and keyless.</p>
</section>`;

/** GET / — the landing page: the headline price index, four key stats, the brief of the day,
 *  and the links to every page and data endpoint. Server-rendered, no client script needed. */
export function landingPageHtml({ board = {}, stats = null, index = null, brief = null, fetchedAt = null, origin = '' } = {}) {
  const st = stats ?? {};
  const b = board ?? {};
  const counts = b.counts ?? {};
  const readAt = fetchedAt ?? b.fetched_at ?? null;
  const idx = index ?? null;
  const today = idx?.today ?? null;
  const delta = idx?.delta ?? null;
  const history = Array.isArray(idx?.history) ? idx.history : [];
  const pricing = st.pricing ?? {};
  const errs = b.errors ?? {};
  const errKeys = Object.keys(errs);

  // ── the headline index ──
  const gapNow = today && today.median_gap_pct !== null && today.median_gap_pct !== undefined
    ? Number(today.median_gap_pct) : (pricing.median_gap_pct ?? null);
  const gapDelta = delta && delta.median_gap_pct !== null && delta.median_gap_pct !== undefined ? Number(delta.median_gap_pct) : null;
  const deltaTxt = gapDelta === null ? '' : ` <span class="pill ${gapDelta >= 0 ? 'warn' : 'ok'}">${gapDelta > 0 ? '+' : ''}${esc(fmtNum(gapDelta, 1))} pts vs ${esc(delta.against_day ?? 'yesterday')}</span>`;
  const indexCard = `<div class="card" id="c-index">
  <div class="k">Daily price index · median gap</div>
  <div class="v" id="c-index-v">${gapNow === null || gapNow === undefined ? 'unavailable' : esc(pct1(gapNow))}</div>
  <div class="n" id="c-index-n">${gapNow === null || gapNow === undefined ? 'no matched model priced on two venues yet' : `cheapest vs priciest venue, across ${esc(fmtNum(today?.matched ?? counts.matched_total ?? 0))} matched models${deltaTxt}`}</div>
</div>`;
  let indexChart = '';
  if (history.length >= 2) {
    try { indexChart = indexHistorySvg(history, { width: 640, height: 210 }); } catch { indexChart = ''; }
  }
  const indexPanel = `<section class="panel" id="index-panel">
  <h2 style="margin-top:0">The daily index${idx?.from_day ? ` <span class="tiny muted">${esc(idx.from_day)} → ${esc(idx.to_day ?? idx.today?.day ?? '')}</span>` : ''}</h2>
  ${indexChart ? `<div class="chartwrap">${indexChart}</div>` : '<p class="empty">History starts the first UTC day the board is stored: one row a day, written at 00:05 UTC. No earlier stored day yet, so there is no line to draw.</p>'}
  <p class="tiny muted">Median gap % = how far the priciest listed venue sits above the cheapest, on the blend (0.75 × input + 0.25 × output), one row per UTC day. The full index with its delta, source wins and movers is at <a href="/stats#index">/stats</a>; the JSON is <a href="/api/stats" class="mono">/api/stats</a> (<span class="mono">index</span>).</p>
</section>`;

  // ── the four key stats ──
  const matched = counts.matched_total ?? counts.matched_any ?? null;
  const ch = Array.isArray(b.cheapest) ? b.cheapest[0] : null;
  const d = b.diem ?? {};
  const a = b.antseed ?? {};
  const asStats = st.antseed ?? {};
  const asSum = asStats.sales_summary ?? a.summary ?? null;
  const cheapestCard = ch
    ? `<div class="card"><div class="k">Cheapest to run anywhere</div><div class="v small">${esc(p1m(ch.blend))}</div><div class="n"><b>${esc(ch.name ?? ch.slug)}</b> ${pill(ch.source, ch.spot === true)} ${esc(p1m(ch.input))} in / ${esc(p1m(ch.output))} out · blended</div></div>`
    : `<div class="card"><div class="k">Cheapest to run anywhere</div><div class="v small">unavailable</div><div class="n">no matched model priced on this read</div></div>`;
  const diemCard = d.unavailable
    ? `<div class="card"><div class="k">DIEM staked · counts only</div><div class="v small">unavailable</div><div class="n">Base read failed — shown as unavailable, never zero</div></div>`
    : `<div class="card"><div class="k">DIEM staked · counts only</div><div class="v small">${esc(fmtNum(d.staked, 0))}</div><div class="n">${esc(fmtNum(d.share_pct, 1))}% of ${esc(fmtNum(d.supply, 0))} supply${d.stale ? ' · <span class="pill warn">stale</span> last good read' : ''} · <a href="/diem">history →</a></div></div>`;
  const antCard = a.ok === false
    ? `<div class="card"><div class="k">AntSeed settled · 24h</div><div class="v small">unavailable</div><div class="n">antseedstats did not answer — empty, not zero</div></div>`
    : `<div class="card"><div class="k">AntSeed settled · 24h</div><div class="v small">${esc(fmtUsd(asSum?.settled_24h_usd ?? a.settled_24h_usd))}</div><div class="n">${esc(fmtNum(asSum?.sellers ?? a.sellers))} sellers · ${esc(fmtNum(asSum?.buyers_24h ?? a.buyers_24h))} buyers in 24h · <a href="/venues#antseed">venues →</a></div></div>`;
  const cards = `<section class="cards tiles-4" aria-label="key numbers">
  ${indexCard}
  <div class="card"><div class="k">Matched models</div><div class="v">${matched === null ? 'unavailable' : esc(fmtNum(matched))}</div><div class="n">${counts.matched_openrouter !== null && counts.matched_openrouter !== undefined ? `${esc(fmtNum(counts.matched_openrouter))} on OpenRouter, ${esc(fmtNum(counts.matched_antseed))} on AntSeed, ${esc(fmtNum(counts.matched_deepinfra))} on DeepInfra, ${esc(fmtNum(counts.matched_surplus))} on Surplus` : 'same model on 2+ venues'} · ${esc(fmtNum(counts.free_rows ?? 0))} free rows kept apart</div></div>
  ${cheapestCard}
  ${diemCard}
</section>`;

  // ── the brief of the day (from the stored snapshots only) ──
  const br = brief && brief.unavailable !== true && brief.day ? brief : null;
  let briefPanel;
  if (br) {
    const movers = Array.isArray(br.top_movers) ? br.top_movers.slice(0, 4) : [];
    const byV = br.by_venue ?? null;
    const cov = br.coverage ?? null;
    const lowCov = br.low_coverage === true;
    briefPanel = `<section class="panel" id="brief">
  <h2 style="margin-top:0">Brief of the day <span class="tiny muted">${esc(br.day)}${br.prev_day ? ` vs ${esc(br.prev_day)}` : ''}</span></h2>
  <p class="brief-head" id="brief-headline" style="font-size:16px;font-weight:650;margin:2px 0 6px">${esc(br.headline ?? '')}</p>
  ${br.text ? `<p class="sub" id="brief-text">${esc(br.text)}</p>` : ''}
  ${lowCov ? `<div class="banner" id="low-coverage"><b>Low coverage.</b> ${cov ? `Only ${esc(pct1(Math.round((cov.coverage ?? 0) * 1000) / 10))} of the smaller day's models were matched on both days` : 'Coverage could not be measured'}, so the day's total change count and the gap are not reported — only the row-backed move above is named. <a href="/changes">See the rows →</a></div>` : ''}
  ${byV && !lowCov ? `<div class="tiles cols-3" style="margin-top:8px">
${tile('Price changes', fmtNum(br.counts?.changes ?? 0), br.counts?.models !== undefined ? `${fmtNum(br.counts.models)} models` : '')}
${tile('Venice', fmtNum(byV.venice ?? 0), 'changes')}
${tile('OpenRouter', fmtNum(byV.openrouter ?? 0), 'changes')}
${tile('AntSeed', fmtNum(byV.antseed ?? 0), 'changes')}
${tile('DeepInfra', fmtNum(byV.deepinfra ?? 0), 'changes')}
${tile('Surplus', fmtNum(byV.surplus ?? 0), 'changes')}
${tile('Gaps', br.gaps && br.gaps.models_with_gap !== null && br.gaps.models_with_gap !== undefined ? fmtNum(br.gaps.models_with_gap) : '—', br.gaps && br.gaps.median_gap_pct !== null && br.gaps.median_gap_pct !== undefined ? `median ${pct1(br.gaps.median_gap_pct)}` : 'not measured')}
</div>` : ''}
  ${movers.length ? `<h3 style="margin-top:12px">Biggest moves</h3><div class="scroll"><table><thead><tr><th class="left">Model</th><th class="left">Venue</th><th>Old</th><th>New</th><th class="left">Moved</th></tr></thead><tbody>${movers.map((m) => `<tr><td class="left"><a href="/m/${encodeURIComponent(m.slug ?? '')}">${esc(m.name ?? m.slug ?? '—')}</a></td><td class="left">${esc(m.venue ?? m.source ?? '—')}${m.spot === true ? ' <span class="pill warn">spot</span>' : ''}${m.field ? ` <span class="tiny muted">${esc(m.field)}</span>` : ''}</td><td>${esc(p1m(m.from))}</td><td>${esc(p1m(m.to))}</td><td class="left"><span class="pill ${m.word === 'raised' ? 'warn' : 'ok'}">${esc(m.word ?? '—')}</span></td></tr>`).join('')}</tbody></table></div>` : ''}
  ${movers.some((m) => m.spot === true) ? `<p class="tiny muted" id="spot-note" style="margin:6px 0 0">${esc(br.spot_note ?? SPOT_NOTE)}</p>` : ''}
  <p class="tiny muted" style="margin-top:10px">Computed from the two stored daily snapshots only (never a live read), so every direction word comes from the old → new pair printed beside it. <a href="/changes">Every price change →</a> · JSON: <a href="/api/daily-brief" class="mono">/api/daily-brief</a></p>
</section>`;
  } else {
    briefPanel = `<section class="panel" id="brief">
  <h2 style="margin-top:0">Brief of the day</h2>
  <p><span class="pill warn">unavailable</span> <span class="tiny muted">${esc(brief?.error ?? 'the daily brief needs two stored snapshots; a failed read is unavailable, never a page of zeros')}</span></p>
  <p class="tiny muted">A brief is computed from the two latest stored UTC-day snapshots. The first stored day has no earlier day to compare against yet. JSON: <a href="/api/daily-brief" class="mono">/api/daily-brief</a>.</p>
</section>`;
  }

  // ── the links ──
  const links = [
    { href: '/prices', title: 'Prices', text: 'Searchable, sortable table: every matched model across Venice, OpenRouter, AntSeed, DeepInfra and Surplus — cheapest place, blend and gap.' },
    { href: '/venues', title: 'Venues', text: 'One section each: what Venice, OpenRouter, AntSeed, DeepInfra and Surplus list, what each is cheapest on, how fresh the read is.' },
    { href: '/leaderboard', title: 'Leaderboard', text: 'Which venue is cheapest most often: the share of compared models each venue has the lowest posted list price on, per input and output basis.' },
    { href: '/index', title: 'Price index', text: 'What a fixed basket of popular models costs day by day: each model at its cheapest posted venue, summed, with the per-venue coverage-normalised mean and the change since the previous day.' },
    { href: '/cost', title: 'Cost estimator', text: 'What a model costs to run per month: calls per day, tokens in and out per call and the share of input tokens served from cache, priced per venue from the stored day snapshot, cheapest first — with a code-made PNG card.' },
    { href: '/diem', title: 'DIEM', text: 'Supply, staked and share staked from Base — counts only, never a price — with the daily history.' },
    { href: '/changes', title: 'Changes', text: 'Every price change per UTC day across the stored snapshots: old → new, % and direction, with the coverage alarm.' },
    { href: '/stats', title: 'Statistics', text: 'The daily index, biggest movers, gap histogram, which venue is cheapest, AntSeed concentration, Surplus spot discounts.' },
    { href: '/calculator', title: 'Calculator', text: 'Enter tokens per day and get the 30-day bill per venue, cheapest first — or a whole stack of models.' },
    { href: '/charts', title: 'Charts & badges', text: 'Embeddable, self-updating SVGs for your README: the daily gap chart, the changes chart, badges, with copy-paste snippets.' },
    { href: '/api-docs', title: 'API & MCP', text: 'Every JSON endpoint, the keyless MCP server for AI agents, badges, the Atom feed and the CSV.' },
    { href: '/about', title: 'About & methods', text: 'Sources, matching, the blend, the coverage rules and what the board will never claim.' },
    { href: '/api/daily-brief', title: 'Daily brief', text: 'The self-writing brief of the day computed from the two stored snapshots — the row-backed moves, the counts, the coverage alarm — as JSON, with a card at /card/brief.svg.' },
  ];
  const linkGrid = `<div class="linkgrid" id="links">${links.map((l) => `<a class="linkcard" href="${esc(l.href)}"><b>${esc(l.title)}</b><span>${esc(l.text)}</span></a>`).join('')}</div>`;

  const errBanner = errKeys.length
    ? `<div class="banner" id="errors"><b>Some sources did not answer on this read:</b> ${errKeys.map((k) => `<span class="mono">${esc(k)}</span>`).join(', ')}. Their columns are empty, not zero.</div>`
    : '';

  const body = `<main class="wrap">
<header class="pagehead">
  <h1>What AI inference costs, <em>on every venue.</em></h1>
  <p class="sub">The same model priced on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence — USD per 1M tokens, read live from each public list, with the daily index, the day's changes and on-chain settlement counts. No key.</p>
  <div class="stamp" id="stamp">Data as of <b>${esc(when(readAt))} UTC</b>. Venice: ${errs.venice ? 'unavailable' : `${esc(fmtNum(counts.venice_text_priced))} priced rows`} · OpenRouter: ${errs.openrouter ? 'unavailable' : `${esc(fmtNum(counts.openrouter_priced))} priced models`} · AntSeed: ${a.ok === false ? 'unavailable' : `${esc(fmtNum(a.listings_read))} trusted listings`} · DeepInfra: ${errs.deepinfra || (b.deepinfra && b.deepinfra.ok === false) ? 'unavailable' : `${esc(fmtNum(counts.deepinfra_priced))} priced models`} · Surplus: ${b.surplus && b.surplus.ok === false ? 'unavailable' : `${esc(fmtNum(b.surplus?.reference_models))} reference models, ${b.surplus && b.surplus.markets_ok ? `${esc(fmtNum(b.surplus.markets))} live markets` : 'live spot market unavailable'}`} · DIEM: ${d.unavailable ? 'unavailable' : d.stale ? 'stale, last good read' : 'Base eth_call'}.</div>
</header>
${errBanner}
${cards}
${indexPanel}
${briefPanel}
<h2 id="pages">Every page</h2>
${linkGrid}
<section class="panel" id="agents">
  <h3>For AI agents</h3>
  <p class="tiny muted">The board is a keyless, free, read-only MCP server and a set of JSON endpoints: <span class="mono">POST /mcp</span> (JSON-RPC 2.0) with 10 tools — <span class="mono">get_model_price</span>, <span class="mono">cheapest_models</span>, <span class="mono">price_changes</span>, <span class="mono">price_index</span>, <span class="mono">diem</span>, <span class="mono">venue_leaderboard</span>, <span class="mono">inference_index</span>, <span class="mono">daily_finding</span>, <span class="mono">cost_to_run</span>, <span class="mono">price_history</span>. The install page (copy-paste config for Claude, Cursor, VS Code, Windsurf) is at <a href="/mcp">/mcp</a>; the server card is <a href="/.well-known/mcp.json" class="mono">/.well-known/mcp.json</a>. All endpoints, the badges and the Atom feed are documented at <a href="/api-docs">/api-docs</a>; <a href="/llms.txt">llms.txt</a> is the same in plain text.</p>
  <p class="tiny muted">Also: <a href="/api/usage" class="mono">/api/usage</a> (the board's own traffic, read from its request log) · <a href="/cards">/cards</a> (stat cards for X: every card as SVG and PNG) · <a href="/chart/gap.svg?days=14" class="mono">GET /chart/gap.svg?days=14</a> and <a href="/chart/changes.svg?days=14" class="mono">GET /chart/changes.svg?days=14</a> (embeddable charts) · <a href="/feed.xml">/feed.xml</a> (Atom) · <a href="/api/prices.csv" class="mono">/api/prices.csv</a>.</p>
</section>
</main>`;

  return pageShell({
    title: 'Inference price board — Venice vs OpenRouter vs AntSeed vs Surplus',
    description: 'What the same AI model costs on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence (USD per 1M tokens), with the daily price index, the day\'s changes, DIEM staked counts and a keyless MCP server for agents.',
    active: 'home',
    trail: [],
    fetchedAt: readAt,
    body,
    noSearchScript: false,
  });
}

/** GET /charts — the embeddable gallery: the self-updating charts and badges with copy-paste
 *  Markdown and HTML, plus links to every stat card (SVG + PNG) and the /cards gallery. */
export function chartsPageHtml({ origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const embeds = embedGalleryHtml({ origin: base });
  const cards = CARD_NAMES.map((n) => `<a class="linkcard" href="/card/${esc(n)}.svg"><b>${esc(n)}</b><span>${esc(CARD_TITLES[n] ?? '')} — <span class="mono">/card/${esc(n)}.svg</span> · <span class="mono">/card/${esc(n)}.png</span></span></a>`).join('');
  const body = `<main class="wrap">
<header class="pagehead">
  <h1>Charts &amp; <em>badges.</em></h1>
  <p class="sub">Live SVGs that update by themselves: embed one in a README or a site with <span class="mono">&lt;img src&gt;</span> inside an <span class="mono">&lt;a href&gt;</span> that links back to the board. No key, no script, no external font — inline SVG text only. A window with no recorded day draws a grey “no data yet” panel, never a zero line. <span class="mono">?theme=dark</span> for dark pages, <span class="mono">?days=1..90</span> (default 14) for the window; <span class="mono">image/svg+xml</span>, 5-minute cache.</p>
</header>
<section class="panel" id="embed">
<h2 style="margin-top:0">Embeddable charts and badges</h2>
${embeds}
</section>
<section class="panel" id="cards">
<h2 style="margin-top:0">Stat cards for X</h2>
<p class="tiny muted">Every stat is a 1200 × 630 card rendered from the same live read as the board, as an SVG at <span class="mono">/card/&lt;name&gt;.svg</span> and a PNG at <span class="mono">/card/&lt;name&gt;.png</span> (10-minute cache) so it can be posted without an image model. One model's spread: <span class="mono">/card/spread.png?slug=&lt;slug&gt;</span>. The gallery with every preview: <a href="/cards">/cards</a>.</p>
<div class="linkgrid">${cards}</div>
</section>
<section class="panel" id="data">
<h3>The numbers behind the charts</h3>
<p class="tiny muted">The gap chart reads the daily price index at <a href="/api/stats" class="mono">/api/stats</a> (<span class="mono">index.history</span>); the changes chart reads the stored daily change counts at <a href="/api/changes" class="mono">/api/changes</a>. The stored tables (<span class="mono">price_index</span>, <span class="mono">daily_changes</span>) are one row per UTC day, written by the daily job at 00:05 UTC or the first request of the day.</p>
</section>
</main>`;
  return pageShell({
    title: 'Charts and badges — embeddable inference price charts — price board',
    description: 'Embeddable, self-updating SVG charts and badges for AI inference prices: the daily cross-venue gap, price changes per day, and a badge per model, with copy-paste Markdown and HTML.',
    active: 'charts',
    trail: [{ label: 'Charts' }],
    fetchedAt,
    body,
    noSearchScript: true,
  });
}

/** GET /api-docs — every endpoint, the MCP server, the badges, the Atom feed and the CSV. */
export function apiDocsPageHtml({ origin = '', fetchedAt = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const endpoints = [
    ['GET /api/prices', 'Every priced row: Venice, OpenRouter, AntSeed, DeepInfra, Surplus (reference + spot), cheapest, priciest, % gap, vs_openrouter; <span class="mono">free_rows</span> kept apart. <b>v32 pinned read</b>: <span class="mono">?snapshot=&lt;YYYY-MM-DD&gt;</span> or <span class="mono">?read_at=&lt;ISO&gt;</span> serves the STORED day snapshot the venue leaderboard ranked — the same rows (v, o, a, d, p, pl, pr, x, f) and one <span class="mono">read_at</span> — with no live source read: <span class="mono">pinned:true, read_at, snapshot {day, read_at, snapshot_url}, row_keys, pricing_rule, rows, free_rows, snapshot_rows</span>. <b>v34</b>: <span class="mono">pl</span> = surplus.lowest and <span class="mono">pr</span> = surplus.reference are stored apart so the count of Surplus rows where lowest &lt; reference is computed, not guessed, and the pinned payload carries the same <span class="mono">pricing_rule.surplus_lowest_below_reference</span> block the leaderboard does. An absent snapshot is 404 <span class="mono">{"error": ...}</span> (503 when the stored snapshots cannot be read), never a fresh read or zeros.'],
    ['GET /api/board', 'Everything the landing page shows in one call: counts, rows, free rows, cheapest, changes, stats, index, trends and sparks.'],
    ['GET /api/model?slug=&lt;slug&gt;', 'One model with its per-venue prices and its history by stored day.'],
    ['GET /api/history?slug=&lt;slug&gt;', 'The legacy per-source series: price per venue by UTC day from the snapshots (incl. the Surplus spot ask).'],
    ['GET /api/history?model=&lt;slug&gt;&amp;days=N', 'v38: the price history of one named model, day by day, computed ONLY from the stored day snapshots (the same rows <span class="mono">GET /api/prices?snapshot=&lt;day&gt;</span> serves; no fresh upstream read, no snapshot write) — the series behind the daily finding. <span class="mono">model</span> is required (a slug in the stored snapshots; popular basket spellings resolve); <span class="mono">days</span> (default 30, <b>clamped</b> 7..90; a non-number is 400) is the window in stored day snapshots. Per day, oldest first: <span class="mono">{day, stored, read_at, coverage ("full" when the stored day lists the model on all five venues, else "partial"), listed_venues, venues {venice, openrouter, antseed, deepinfra, surplus: {input, output, kind ("list" for posted-list venues, "ask" for AntSeed), listed, missing_reason?}}, cheapest_posted_list (Venice, OpenRouter, DeepInfra, Surplus ONLY — AntSeed excluded — the lowest posted-list input price, ties counted, kind "posted_list"), cheapest_including_asks (all five venues, AntSeed\'s seller ask included; kind "ask" when AntSeed wins), missing_reason?}</span>. A calendar day in the window with no stored snapshot is a row with <span class="mono">stored: false</span>, every venue <span class="mono">null</span> and <span class="mono">missing_reason "no snapshot stored for this UTC day"</span> — never $0; a venue that does not list the model is <span class="mono">null</span> with a <span class="mono">missing_reason</span>, never $0. <span class="mono">summary</span>: <span class="mono">requested_days, days_clamped, window_days, window_start, window_end, stored_days, gap_days, days_with_data, days_with_posted_list, current_day, current_cheapest_posted_list, current_cheapest_including_asks, venue_days_cheapest_posted_list</span> (how many stored days each posted-list venue was the cheapest), <span class="mono">cheapest_posted_list_change_over_window {pct, from_day, to_day, from_venue, to_venue, from_input_usd, to_input_usd, direction, venue_changed, reason?}</span> (<span class="mono">pct</span> = the newest stored day\'s cheapest posted-list input vs the FIRST stored day of the window, 1 decimal; <span class="mono">null</span> with a <span class="mono">reason</span> when the first stored day does not list the model on a posted-list venue or the window has fewer than 2 stored days), <span class="mono">venue_that_changed_cheapest {day, from_day, from_venue, to_venue, from_venues, to_venues, from_input_usd, to_input_usd, reason?}</span> (the most recent stored day whose cheapest posted-list venue set differs from the previous stored day with posted-list data, walking back from the newest day; <span class="mono">day</span> null with a reason when it never changed), <span class="mono">spread_now {day, cheapest, most_expensive, pct, venues_listed, reason?}</span> (the most expensive posted-list venue vs the cheapest on the newest stored day). Also <span class="mono">slug, model {slug, name, key, model_page_url, page_url, api_url}, params, snapshot {day, read_at, snapshot_url, stored_days_read, stored_days_in_window, window_start, window_end, fresh_read: false}, source, pricing_rule, basis, note</span>. An unknown model is 404 with <span class="mono">known_slugs</span>, a missing model 400, no stored snapshot 503 — never zeros. Page: <a href="/history">/history</a>; MCP tool: <span class="mono">price_history {model, days?}</span>'],
    ['GET /history?model=&lt;slug&gt;&amp;days=N', 'v38: the price-history page — mobile-first, server-rendered, no script, no fetch: the plain-words summary (cheapest posted list, the venue that was cheapest on N of M stored days, the change over the window, the day the cheapest venue last changed, the spread now), a code-drawn inline SVG multi-line chart of the posted-list input price per venue over the days on a log scale (missing days are gaps, never zeros; AntSeed\'s seller ask is a dashed line), the table of the days inside an <span class="mono">overflow-x:auto</span> box, the pricing rule, a days picker (7/14/30/60/90) and the links back to <span class="mono">/m/&lt;slug&gt;</span>, <span class="mono">/cost</span>, <span class="mono">/finding</span>, <span class="mono">/mcp</span> and the home page. <span class="mono">?model=</span> picks the model; with none it is the model <span class="mono">/api/finding</span> picks today. No stored snapshot renders the unavailable panel, never a table of zeros.'],
    ['GET /api/watchlist?slugs=a,b,c', 'The board rows for a slug list.'],
    ['GET /api/index?basket=&min_venues=', 'v31: the inference price index — a fixed basket of the most widely listed popular models (see <span class="mono">basket_models</span> and <span class="mono">basket_skipped</span>), computed from the stored daily snapshots. <span class="mono">?basket=popular</span> (the only basket), <span class="mono">?min_venues=1..5</span> (default 3) and <span class="mono">?detail=1</span> (per-model cheapest venue per stored day); <span class="mono">?detail=1</span> adds the per-model cheapest venue per stored day. Top level: <span class="mono">generated_at, read_at, snapshot_day, basket, min_venues, basket_size, basket_definition [name], basket_models [{name, slug, venues}], basket_skipped [{name, slug, venues, reason}], basket_absent [name], headline {input_usd, output_usd, models_priced, basket_size}, venues, change_1d, change_1d_reason, change_since_first, change_since_first_reason, history, days, note</span>. Per venue, per stored day: <span class="mono">models_covered, coverage_pct, input_sum_usd, output_sum_usd, mean_input_usd, mean_output_usd</span> (the coverage-normalised cost = the sum divided by the basket models that venue lists; null when it lists none, never $0). The headline is the cheapest posted input price and the cheapest posted output price for each basket model summed over the basket (each model at its cheapest venue, ties counted once). <span class="mono">change_1d</span> (vs the previous stored day) and <span class="mono">change_since_first</span> (vs the earliest stored day) are <span class="mono">{against_day, days_back, models_priced, input, output}</span> with <span class="mono">from_usd, to_usd, delta_usd, pct</span>, or null with a reason string when there is no earlier stored day or the basket coverage differs — never 0. Posted list prices only (the Surplus live spot ask is never used); a missing price is never $0. No snapshot or no basket model is 503 <span class="mono">{"error": ...}</span>. Page: <a href="/index">/index</a>; MCP tool: <span class="mono">inference_index</span>.'],
    ['GET /api/finding?day=&lt;YYYY-MM-DD&gt;', 'v33 (v36: power-of-10 move guard, moved venue named, cheapest posted list split from cheapest including asks; v39: venues are compared ONLY when listed on BOTH stored days, a growing tie is <span class="mono">tie_added</span> never <span class="mono">changed</span>, a model is picked ONLY when the cheapest posted-list price itself moved on a posted-list venue stored on both days — otherwise <span class="mono">pick: null, model: null, headline: null, change: null</span> and <span class="mono">reasons[]</span> / <span class="mono">reasons_detail</span> say why (no_earlier_stored_day, no_both_day_posted_list_venue, no_both_day_venue_cheapest_move, tie_added_only, venues_added_unpriced, coverage_growth, unchanged, all_candidates_skipped_by_power_of_10_guard); <span class="mono">moved_venue</span> is named only when its own price moved and it was in the cheapest set on one of the two days; <span class="mono">coverage</span> gives per venue rows_prev_day / rows_today / rows_both_days / appeared_today; <span class="mono">both_day_rule</span> states the rule in words; <span class="mono">pick</span> mirrors <span class="mono">model</span>, <span class="mono">pick_kind</span> is <span class="mono">both_day_venue_cheapest_move</span>, <span class="mono">baseline_day</span> is the day compared against, <span class="mono">fallback_model</span> is the top-ranked basket model when nothing was picked): the day\'s named finding — one popular model, ready to post, computed ONLY from the stored day snapshots (the same rows <span class="mono">GET /api/prices?snapshot=&lt;day&gt;</span> serves; no fresh upstream read, no snapshot write). Top level: <span class="mono">day, read_at, snapshot_url, pinned</span> (true when <span class="mono">?day</span> asked for a stored day), <span class="mono">pinned_note</span> (which snapshot day and read_at the finding was computed from), <span class="mono">model {name, slug, card_url, card_svg_url, model_page_url}, venues</span> (all five in board order: <span class="mono">{venue, label, listed, posted_list, kind, input_usd, output_usd}</span>; <span class="mono">kind</span> is <span class="mono">posted_list</span> for Venice, OpenRouter, DeepInfra and Surplus and <span class="mono">ask</span> for AntSeed — ONE SELLER\'S ASK, never a posted list price; a venue that does not list the model is <span class="mono">listed:false</span> with <span class="mono">input_usd/output_usd null</span> and <span class="mono">note:&nbsp;"not listed"</span>, never $0), <span class="mono">cheapest {venue, label, input_usd, output_usd, tied, tied_with, kind}</span> (lowest input across all five venues, AntSeed\'s ask included; an exact tie counts for every tied venue), <b>v36</b> <span class="mono">cheapest_posted_list {venue, label, input_usd, output_usd, tied, tied_with, kind, venues_considered}</span> (the lowest POSTED LIST input among Venice, OpenRouter, DeepInfra and Surplus ONLY — AntSeed excluded; null when no posted-list venue lists it) and <span class="mono">cheapest_including_asks {venue, label, input_usd, output_usd, tied, tied_with, kind, includes_asks, venues_considered}</span> (the lowest input across all five venues, AntSeed\'s seller ask included; <span class="mono">kind: "ask"</span> when AntSeed wins), <span class="mono">next_cheapest, next_posted_list, priciest, spread_pct</span> (cheapest vs the next cheapest distinct input; 0 when every listing venue posts the same input price), <span class="mono">spread_max_pct</span> (cheapest vs the most expensive input), <span class="mono">spread_posted_list_pct</span>, <span class="mono">venues_listed, change {vs_day, cheapest_venue_changed, cheapest_posted_list_changed, previous_cheapest, previous_cheapest_posted_list, moved_venue, moved_venues, moved_venue_rule, moves [{venue, label, field, from, to}], venues_added, venues_removed, reason?}</span> (<span class="mono">moved_venue</span> = the venue that moved that best explains the day: <span class="mono">{venue, label, input {from, to, pct, direction}|null, output {...}|null, cheapest_set_change}</span>; the change flags are null with a reason when there is no earlier stored day or the model is not listed then), <b>v36</b> <span class="mono">skipped [{slug, model_name, venue, venue_label, prev {input, output}, cur {input, output}, k_in, k_out, same_k, reason: "exact_power_of_10_both_sides", rank}]</span>, <span class="mono">power_of_10_guard {rule, reasons, skipped_entries, candidates_skipped, all_candidates_skipped, tolerance, days, note?}</span>, <span class="mono">power_of_10_scan {days, rows_compared, count (null with a reason when there is no earlier stored day), listed (capped at 25), capped, cap}</span> (every model x venue row across ALL models in the two stored days whose input AND output both moved by an exact power of ten), <span class="mono">headline</span> (one line, under 280 chars, voice-safe: names the venue that moved and the move, says <span class="mono">posted list</span> only for posted-list venues and <span class="mono">seller ask</span> for AntSeed), <span class="mono">pricing_rule</span> (the rule in words: AntSeed = seller asks, excluded from posted-list comparisons; Surplus = <span class="mono">surplus.lowest</span> falling back to <span class="mono">surplus.reference</span>; missing = &quot;not listed&quot;, never $0; prices USD per 1M tokens), <span class="mono">basis</span>, <span class="mono">pick_rule</span>, <span class="mono">basket, min_venues, models_ranked, runners</span> (the next 5 in the same order, guard-skipped candidates left out), <span class="mono">note</span>. <b>Picking rule</b> (deterministic): the pool is the fixed popular basket (<span class="mono">POPULAR_BASKET</span>, the same basket as <span class="mono">/api/index</span>) — models listed on at least 3 of the five venues; rank by (1) <b>cheapest venue changed</b> vs the previous stored day, then (2) <b>largest input spread between the cheapest and the most expensive venue</b>, then (3) the fixed basket order. <b>Power-of-10 guard</b>: a candidate is skipped when any venue\'s input AND output both moved by an exact power of ten between the two stored days (cur / prev = 10^k, k a non-zero integer, tolerance 1e-6) — a decimal slip or unit mismatch in one stored row, not a repricing; the picker falls back to the next candidate in the same order. <b>Both stored days (v39)</b>: only venues listed on BOTH stored days are compared — a venue recorded on one day only is listed in <span class="mono">change.venues_added</span> / <span class="mono">venues_removed</span> and is never a price change; a tie that grows at the same cheapest price is <span class="mono">tie_added</span>, never <span class="mono">changed</span>; key 1 of the picker is a genuine both-day move of the cheapest posted-list price (<span class="mono">cheapest_posted_list_change_kind: "moved"</span>), and without one <span class="mono">pick</span> is <span class="mono">null</span> with <span class="mono">reasons[]</span> — never a fabricated change. <span class="mono">coverage</span> shows, per venue, the rows stored on the previous day, on today and the overlap (<span class="mono">rows_prev_day</span>, <span class="mono">rows_today</span>, <span class="mono">rows_both_days</span>, <span class="mono">appeared_today</span>). <span class="mono">?day=&lt;YYYY-MM-DD&gt;</span> pins a stored day (the stored day before it is the change baseline). A malformed day is 400, a pinned day that is not stored is 404 with the stored days, no stored snapshot at all is 503 <span class="mono">{"error": ...}</span> — never zeros. Page: <a href="/finding">/finding</a>; MCP tool: <span class="mono">daily_finding</span>.'],
    ['GET /api/cost?model=&lt;slug&gt;&amp;calls_per_day=&amp;tokens_in=&amp;tokens_out=&amp;cache_hit=&amp;days=', 'v37: the agent cost estimator (cache-aware) — v37 documents the arguments as <span class="mono">model, calls_per_day, tokens_in, tokens_out</span> (per call), <span class="mono">cache_hit</span> and <span class="mono">days</span> (1..365, default 30), accepting the v35 names <span class="mono">tokens_in_per_call</span> and <span class="mono">tokens_out_per_call</span> as aliases; v37 adds <span class="mono">slug, params</span> (every argument echoed with its defaults), <span class="mono">snapshot {day, read_at, snapshot_url, pinned}, days, assumptions_list, pricing_rule, cheapest_posted_list</span> (the cheapest venue among Venice, OpenRouter, DeepInfra and Surplus only — AntSeed excluded), <span class="mono">most_expensive, savings_percent, diem_to_stake_per_day</span> (ceil of the cheapest daily_usd: 1 staked DIEM buys about $1 a day of inference credit) <span class="mono">and diem {rule, per_day, basis, note}</span>; each venue row adds <span class="mono">pricing</span> (<span class="mono">"posted_list"</span> or <span class="mono">"ask"</span> — AntSeed is always an ask), <span class="mono">input, output, cached_input_price, cache_rate_available</span> (false where the venue publishes no cached-input price: cache_hit then bills every input token at the posted input price, never an assumed discount), <span class="mono">cache_rate_note, total_usd</span> (daily_usd × days) <span class="mono">and cheapest</span> (true for every venue tied at rank 1). v35: what one model costs to run for a workload, on each of the five venues, computed ONLY from the stored day snapshots (the same rows <span class="mono">GET /api/prices?snapshot=&lt;day&gt;</span> serves; no fresh upstream read, no snapshot write). <span class="mono">model</span> is required (a slug in the stored snapshot; popular basket spellings resolve); <span class="mono">calls_per_day</span> (default 100, &gt; 0), <span class="mono">tokens_in_per_call</span> (default 20000), <span class="mono">tokens_out_per_call</span> (default 2000), <span class="mono">cache_hit</span> (0..1, default 0: the share of INPUT tokens served from the venue\'s prompt cache) and <span class="mono">day</span> (YYYY-MM-DD, optional: pin a stored day). Per venue (all five, ranked cheapest to most expensive by <span class="mono">monthly_usd</span>, unlisted venues last): <span class="mono">venue, label, listed, rank, input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m</span> (the cached-input price the venue\'s posted list publishes — Venice <span class="mono">vc</span>, OpenRouter <span class="mono">oc</span>, DeepInfra <span class="mono">dc</span> in the stored snapshot row — or <span class="mono">null</span> when it publishes none, never $0), <span class="mono">cached_input_published, input_basis</span> (<span class="mono">"cached"</span> when a cached-input price is applied to <span class="mono">cache_hit</span> of the input tokens, else <span class="mono">"list"</span>), <span class="mono">input_cost_daily_usd, output_cost_daily_usd, daily_usd, monthly_usd</span> (30 days), <span class="mono">tied_with, saving_vs_priciest_monthly_usd, saving_vs_priciest_pct, note?</span>. Top level: <span class="mono">day, read_at, snapshot_url, pinned, model {slug, name, key, model_page_url, card_url (/card/cost/&lt;slug&gt;.png with the non-default workload args), card_svg_url, price_card_url}, free_listing, workload {calls_per_day, tokens_in_per_call, tokens_out_per_call, cache_hit, days: 30, tokens_in_per_day, tokens_out_per_day, cached_input_tokens_per_day, fresh_input_tokens_per_day}, assumptions, venues, ranking, venues_listed, cheapest {venue, label, monthly_usd, daily_usd, tied, tied_with}, priciest, saving {monthly_usd, pct, vs, basis}, cache {hit, venues_with_cached_price, venues_without_cached_price, cached_input_keys, note}, basis, note</span>. Ties: venues with the same <span class="mono">monthly_usd</span> share a rank and are counted as ties; <span class="mono">saving</span> is the cheapest vs the most expensive listed venue (<span class="mono">saving.pct</span> = the saving as a share of the priciest bill), null with a reason when fewer than two venues list the model. Posted list prices only: the Surplus live spot ask is never in the cost; AntSeed is one seller\'s ask, not a posted list price; a missing venue is null / "not listed", never $0; monthly = 30 days. A missing model, a bad number or an unknown model is 400 <span class="mono">{"error": ...}</span> (an unknown model carries <span class="mono">known_slugs</span> and an example as a hint); no stored snapshot is 503; a pinned day that is not stored is 404 with the stored days. Page: <a href="/cost">/cost</a>; card: <span class="mono">/card/cost/&lt;slug&gt;.png</span>; MCP tool: <span class="mono">cost_to_run</span>.'],
    ['GET /api/leaderboard', 'v30/v32: which venue is cheapest most often, across the board\'s whole model list, computed from a STORED day snapshot (<span class="mono">read_at</span> = the snapshot timestamp, <span class="mono">snapshot_day</span>). <b>v32</b>: <span class="mono">snapshot {day, read_at, snapshot_url}</span> points at the pinned read (<span class="mono">GET snapshot_url</span> = <span class="mono">/api/prices?snapshot=&lt;day&gt;&amp;read_at=&lt;ISO&gt;</span>) that serves the exact rows ranked (same numbers, one read_at, no fresh source read) so a checker can recount; <span class="mono">tables {all_venues, posted_list_only}</span> where <span class="mono">posted_list_only</span> is the same leaderboard WITHOUT AntSeed (posted list prices only: Venice, OpenRouter, DeepInfra, Surplus); <span class="mono">pricing_rule</span>: Surplus is priced by <span class="mono">surplus.lowest</span> (the cheapest provider behind it), falling back to <span class="mono">surplus.reference</span>; AntSeed counts as a venue, but its row is ONE SELLER\'S ASK, not a posted list price. Top-level <span class="mono">venues</span> / <span class="mono">bases</span> / <span class="mono">models_compared</span> are unchanged (the all_venues table). <span class="mono">?basis=input|output</span> (default input) and <span class="mono">?min_venues=1..5</span> (default 2). Top level: <span class="mono">generated_at, read_at, snapshot_day, min_venues, basis, models_compared, venues</span> ranked by <span class="mono">share_cheapest_pct</span> desc, and <span class="mono">bases: {input, output}</span>. Set: canonical models with a posted list price on at least <span class="mono">min_venues</span> of Venice, OpenRouter, AntSeed, DeepInfra and Surplus\'s posted list price — the Surplus live spot ask is never in the rank. Per venue: <span class="mono">models_listed</span> (denominator), <span class="mono">cheapest_count</span>, <span class="mono">share_cheapest_pct</span> (1 decimal), <span class="mono">median_premium_over_cheapest_pct</span>, <span class="mono">over_2x_count</span>, <span class="mono">where_it_wins</span>. An exact tie counts for every tied venue. <b>v34</b>: <span class="mono">pricing_rule</span> carries the whole rule written down — per-venue rules, Surplus = <span class="mono">surplus.lowest</span> falling back to <span class="mono">surplus.reference</span>, AntSeed = one seller\'s ask (not a list price), <span class="mono">posted_list_only</span>, ties counted for every tied venue, a missing or not-listed price never $0, the Surplus spot ask excluded, <span class="mono">share_cheapest_pct = cheapest_count / models_listed * 100</span>, <span class="mono">min_venues</span> — plus <span class="mono">surplus_lowest_below_reference</span>: the <b>computed</b> count of Surplus rows on this snapshot where <span class="mono">surplus.lowest</span> &lt; <span class="mono">surplus.reference</span>, per basis (<span class="mono">input {lowest_lt_reference, of}</span>, <span class="mono">output {lowest_lt_reference, of}</span>), from the stored rows <span class="mono">pl</span> = surplus.lowest and <span class="mono">pr</span> = surplus.reference; <span class="mono">recorded:false</span> with a reason on a snapshot stored before v34 recorded them (never 0). And <span class="mono">recount</span>: the exact steps, the pinned request (<span class="mono">GET /api/prices?snapshot=&lt;day&gt;&amp;read_at=&lt;ISO&gt;</span>), the fields to compare (<span class="mono">venue, basis, cheapest_count</span> aka wins, <span class="mono">models_listed</span> aka models_with_price, <span class="mono">share_cheapest_pct</span>), the tie rule and the denominators — so a checker gets the same numbers without inferring anything (the /leaderboard page prints the same steps). No snapshot or no comparable model is 503 <span class="mono">{"error": ...}</span>, never zeros. Page: <a href="/leaderboard">/leaderboard</a>; MCP tool: <span class="mono">venue_leaderboard</span>.'],
    ['GET /api/changes', 'What changed vs the last stored UTC day snapshot, with the coverage gates (<span class="mono">gates</span>) and <span class="mono">last_changed</span> — per (model, source) row: the day its price last moved, <span class="mono">days_flat</span>, and <span class="mono">unchanged_since</span> for a flat row, so a price that has not moved is never read as today\'s evidence.'],
    ['GET /api/daily-brief', 'The self-writing daily brief from the two latest stored snapshots: headline, text, top movers, gaps, coverage and the <span class="mono">post</span> block. <span class="mono">spot_note</span> defines a <span class="mono">spot: true</span> flag (spot = the live Surplus spot best ask from <span class="mono">/api/markets</span>, which varies per offer and is not a posted list price) and <span class="mono">definitions</span> defines every other field in plain words. The same <span class="mono">spot_note</span> rides on every payload that can show a spot flag. 5-minute cache; <span class="mono">?fresh=1</span> bypasses it; 503 <span class="mono">unavailable:true</span> with fewer than two stored days.'],
    ['GET /api/alerts', 'The same diff as JSON, shaped for alerts.'],
    ['GET /api/movers?n=12', 'Biggest movers since yesterday: the largest price change per 1M tokens.'],
    ['GET /api/cheapest?n=20', 'Matched, priced models ranked by the cheapest POSTED venue list price (Venice, OpenRouter, DeepInfra, Surplus reference price list; lowest provider listed); each row keeps its antseed column and carries antseed_offer (one seller\'s offer, not fillable or verified) and spot_ask (the Surplus live spot ask) — neither is the rank key.'],
    ['GET /api/gaps?n=8', 'The widest gaps between the cheapest and the priciest venue.'],
    ['GET /api/sellers?n=10', 'AntSeed top sellers by settled revenue (antseedstats.com, CC BY 4.0).'],
    ['GET /api/stats', 'The inference statistics plus <span class="mono">index</span> (today, yesterday, delta, 60-day history), gap histogram, source wins, AntSeed concentration, Surplus spot stats, DIEM trend, cache savings.'],
    ['GET /api/diem', 'DIEM supply and staked (counts only), from Base; the last good read if stale.'],
    ['GET /api/antseed', 'AntSeed network summary.'],
    ['GET /api/surplus', 'Surplus Intelligence reference matrix and live spot stats.'],
    ['GET /api/deepinfra', 'DeepInfra read status: models priced from its public list (cents per token × 10000 = USD per 1M), matched rows, error when the read failed.'],
    ['GET /api/health', 'What is fresh and what failed, plus <span class="mono">cron</span>: the daily job\'s last run.'],
    ['GET /api/usage', 'The board\'s own traffic from its request log: per day for 14 days, today\'s top paths and referer hosts, MCP tool calls by name and <span class="mono">by_client</span> (client -> tool -> calls, from the request\'s Mcp-Session-Id; a call with no known session is <span class="mono">unattributed</span>), MCP methods and client names. v22: <span class="mono">mcp_tool_calls.sessions</span> {total, dependent, independent, unknown, unknown_pre_v22, unknown_no_data, unattributed_calls} and <span class="mono">.calls</span> {total, dependent, independent, unknown, unattributed} — a session is <span class="mono">dependent</span> (a conversation) when one of its tools/call messages passed an argument (a model slug, source name, venue or model id) that had appeared in the result of an EARLIER tools/call in the same session, otherwise <span class="mono">independent</span> (a list or a probe); a session with no post-v22 entity data is <span class="mono">unknown</span>, never independent, and a call with no session id or a session id the server never issued is <span class="mono">unattributed</span>, never classified. <span class="mono">sessions_line</span> is the same counts in one sentence and <span class="mono">definitions</span> defines every term.'],
    ['GET /api/prices.csv', 'The table as CSV.'],
  ];
  const rows = endpoints.map(([ep, desc]) => `<tr><td class="left mono nowrap">${ep}</td><td class="left wrap-ok">${desc}</td></tr>`).join('');
  const body = `<main class="wrap">
<header class="pagehead">
  <h1>API, MCP and <em>embeds.</em></h1>
  <p class="sub">Read-only, keyless, free. Every JSON response carries <span class="mono">fetched_at</span> and its source; a failed read is <span class="mono">null</span> (or <span class="mono">unavailable</span>), never 0. Units are USD per 1M tokens; blended = 0.75 × input + 0.25 × output. The same list in plain text for agents: <a href="/llms.txt">/llms.txt</a>.</p>
</header>
<section class="panel" id="json">
<h2 style="margin-top:0">JSON endpoints</h2>
<div class="scroll"><table><thead><tr><th class="left">Endpoint</th><th class="left">What it returns</th></tr></thead><tbody>${rows}</tbody></table></div>
<pre>curl -s "${esc(base)}/api/model?slug=gemini-4-carbon"</pre>
<p class="tiny muted">Unknown paths answer 404 with the full endpoint list in <span class="mono">endpoints</span>.</p>
</section>
<section class="panel" id="mcp">
<h2 style="margin-top:0">MCP server for AI agents</h2>
<p class="sub"><span class="mono">POST /mcp</span> speaks JSON-RPC 2.0 (streamable HTTP): <span class="mono">initialize</span>, <span class="mono">tools/list</span>, <span class="mono">tools/call</span>. No key, no account. Nine tools: <span class="mono">get_model_price</span> (Venice, OpenRouter, AntSeed, DeepInfra, Surplus), <span class="mono">cheapest_models</span>, <span class="mono">price_changes</span>, <span class="mono">price_index</span>, <span class="mono">diem</span>, <span class="mono">venue_leaderboard</span> (v30/v34: which venue is cheapest most often, with the full pricing rule written down, the computed Surplus lowest-vs-reference count, the posted-list-only table without AntSeed, and a <span class="mono">recount</span> block), <span class="mono">inference_index</span> (v31: the fixed popular-model basket priced day by day), <span class="mono">daily_finding</span> (v33: the day's named finding — one popular model, its cheapest posted-list venue, its five-venue prices and what changed, from the stored day snapshots), <span class="mono">cost_to_run</span> (v35/v37: the cache-aware cost estimator — a model, calls per day, tokens in and out per call, the share of input tokens cached and the horizon in days, priced per venue from the stored day snapshot, cheapest first; v37 adds <span class="mono">tokens_in</span>, <span class="mono">tokens_out</span>, <span class="mono">days</span>, the snapshot block, <span class="mono">pricing</span> posted_list vs ask, <span class="mono">cache_rate_available</span>, <span class="mono">total_usd</span>, <span class="mono">cheapest_posted_list</span>, <span class="mono">most_expensive</span>, <span class="mono">savings_percent</span> and <span class="mono">diem_to_stake_per_day</span>).</p>
<p class="tiny muted">The install page with copy-paste config for Claude, Claude Code, Cursor, VS Code and Windsurf is at <a href="/mcp">/mcp</a> (send <span class="mono">Accept: text/html</span>); <span class="mono">GET /mcp</span> with <span class="mono">Accept: application/json</span> returns the machine-readable description. The server card is <a href="/.well-known/mcp.json" class="mono">/.well-known/mcp.json</a> (alias <a href="/.well-known/mcp/server-card.json" class="mono">/.well-known/mcp/server-card.json</a>).</p>
<pre>curl -s -X POST "${esc(base)}/mcp" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"diem","arguments":{}}}'</pre>
</section>
<section class="panel" id="embeds">
<h2 style="margin-top:0">Badges, charts and the feed</h2>
<div class="scroll"><table><thead><tr><th class="left">Endpoint</th><th class="left">What it returns</th></tr></thead><tbody>
<tr><td class="left mono nowrap">GET /badge/site.svg</td><td class="left wrap-ok">Embeddable shields-style SVG badge: “inference prices” + matched models and median gap; links back to the board.</td></tr>
<tr><td class="left mono nowrap">GET /badge/&lt;slug&gt;.svg</td><td class="left wrap-ok">Badge for one model: “&lt;venue&gt; cheapest $in/$out” per 1M tokens; links to <span class="mono">/m/&lt;slug&gt;</span>.</td></tr>
<tr><td class="left mono nowrap">GET /chart/gap.svg?days=14</td><td class="left wrap-ok">Self-updating SVG chart of the daily cross-venue median gap % and matched models per UTC day. <span class="mono">?days=1..90</span>, <span class="mono">?theme=dark</span>, 5-minute cache, <span class="mono">image/svg+xml</span>.</td></tr>
<tr><td class="left mono nowrap">GET /chart/changes.svg?days=14</td><td class="left wrap-ok">Self-updating SVG bars: price changes per UTC day. A day with no stored count is a dashed stub (“unavailable”), never a 0 bar.</td></tr>
<tr><td class="left mono nowrap">GET /card/&lt;name&gt;.svg · .png</td><td class="left wrap-ok">Stat cards for X (1200 × 630): overview, index, brief, gaps, diem, cheapest, antseed, surplus, sources, cache, spread (<span class="mono">?slug=</span>).</td></tr>
<tr><td class="left mono nowrap">GET /card/cost/&lt;slug&gt;.png · .svg</td><td class="left wrap-ok">v35: the cost-estimator card (1200 × 630, 10-minute cache): one model's workload line (calls/day, tokens in and out per call, cache hit, 30 days) and the top 3 venue rows ranked by monthly cost, the cheapest row highlighted, drawn in code from the same payload <span class="mono">/api/cost</span> serves. Optional query args <span class="mono">cache_hit</span>, <span class="mono">calls_per_day</span>, <span class="mono">tokens_in_per_call</span>, <span class="mono">tokens_out_per_call</span> and <span class="mono">day</span>. An unknown model is 400 with the known slugs.</td></tr>
<tr><td class="left mono nowrap">GET /card/model/&lt;slug&gt;.png · .svg</td><td class="left wrap-ok">The per-model finding card (1200 × 630, 10-minute cache): one model's posted list price in / out per 1M tokens on Venice, OpenRouter, AntSeed, DeepInfra and Surplus, the posted-cheapest venue row highlighted, the Surplus live spot ask on its own line labelled <i>spot</i>, a venue with no price as “not listed” (never $0). Code-rendered from the same row <span class="mono">/api/model</span> serves; unknown slug is 404. Also on <span class="mono">/api/model</span> as <span class="mono">card_png_url</span>.</td></tr>
<tr><td class="left mono nowrap">GET /feed.xml</td><td class="left wrap-ok">Atom 1.0 feed of the day's price changes, each entry linking to <span class="mono">/m/&lt;slug&gt;</span>.</td></tr>
<tr><td class="left mono nowrap">GET /llms.txt</td><td class="left wrap-ok">What the board is, every endpoint, the units, the blend, matching rules and sources, in plain text.</td></tr>
<tr><td class="left mono nowrap">GET /sitemap.xml</td><td class="left wrap-ok">Every page and model page, lastmod today.</td></tr>
</tbody></table></div>
<p class="tiny muted">Copy-paste snippets for every badge and chart: <a href="/charts">/charts</a>. All stat cards: <a href="/cards">/cards</a>.</p>
</section>
${jobsPanel()}
<section class="panel" id="pages">
<h3>Pages</h3>
<p class="tiny muted">${NAV.map((n) => `<a href="${esc(n.href)}">${esc(n.label)}</a>`).join(' · ')} · ${NAV_MORE.map((m) => `<a href="${esc(m.href)}">${esc(m.label)}</a>`).join(' · ')}</p>
</section>
</main>`;
  return pageShell({
    title: 'API, MCP and embeds — inference price board',
    description: 'Every JSON endpoint of the inference price board, the keyless MCP server for AI agents, embeddable badges and charts, the Atom feed and the CSV.',
    active: 'api',
    trail: [{ label: 'API & MCP' }],
    fetchedAt,
    body,
    noSearchScript: true,
  });
}

/** GET /about — methods, sources, matching, the blend and the coverage rules. */
export function aboutPageHtml({ fetchedAt = null, origin = '' } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '') || 'https://app-runway.automato.workers.dev';
  const body = `<main class="wrap">
<header class="pagehead">
  <h1>About, <em>methods and sources.</em></h1>
  <p class="sub">What this board reads, how it compares venues, and the rules that decide what it will and will not claim. Every number on the site comes from one of these reads; nothing is hand-typed.</p>
</header>
<section class="panel" id="sources">
<h2 style="margin-top:0">Sources</h2>
<div class="scroll"><table><thead><tr><th class="left">Venue</th><th class="left">Read</th><th class="left">Fields</th></tr></thead><tbody>
<tr><td class="left">Venice</td><td class="left wrap-ok"><span class="mono">api.venice.ai/api/v1/models</span></td><td class="left wrap-ok">text models with <span class="mono">model_spec.pricing.{input,output,cache_input}.usd</span>, already USD per 1M tokens.</td></tr>
<tr><td class="left">OpenRouter</td><td class="left wrap-ok"><span class="mono">openrouter.ai/api/v1/models</span></td><td class="left wrap-ok"><span class="mono">pricing.{prompt,completion}</span> per token × 1e6; <span class="mono">input_cache_read</span> is the cached-input price. <span class="mono">:free</span> listings are free rows.</td></tr>
<tr><td class="left">AntSeed</td><td class="left wrap-ok"><span class="mono">antseedstats.com/api/v1/prices?trusted=true</span> (CC BY 4.0, antseedstats.com), <span class="mono">/network/summary</span>, <span class="mono">/sellers</span></td><td class="left wrap-ok">trusted, live listings only; the cheapest paid listing per model. Free ($0) listings are kept apart. Network summary gives sellers, buyers and settled volume; the sellers list gives settled revenue. Counts and volume only, no token price.</td></tr>
<tr><td class="left">Surplus Intelligence</td><td class="left wrap-ok"><span class="mono">api.surplusintelligence.ai/v1/prices</span> and <span class="mono">/api/markets</span></td><td class="left wrap-ok"><span class="mono">/v1/prices</span> is the reference matrix in USD per 1M (provider <span class="mono">venice</span> is the reference price, <span class="mono">lowest</span> the cheapest provider listed); <span class="mono">/api/markets</span> is a live spot best ask in micro-dollars per 1M, divided by 1e6. The spot ask varies per offer.</td></tr>
<tr><td class="left">DeepInfra</td><td class="left wrap-ok"><span class="mono">api.deepinfra.com/models/list</span></td><td class="left wrap-ok">JSON array. <span class="mono">pricing.cents_per_input_token</span> and <span class="mono">cents_per_output_token</span> are CENTS per token, so USD per 1M tokens = cents × 10000. Kept only: <span class="mono">type: "text-generation"</span>, <span class="mono">pricing.type: "tokens"</span>, <span class="mono">private: 0</span>, a finite input price and an output price above 0; <span class="mono">rate_per_input_token_cached</span> is a RATE MULTIPLIER on the input price (0.2 = 20% of input), so the cached-input price in USD per 1M is cents × 10000 × rate, null when the rate is null, 0 or above 1 (never 0, and never above the input price). Private models, embeddings and non-token prices are skipped, never 0.</td></tr>
<tr><td class="left">DIEM</td><td class="left wrap-ok">Base <span class="mono">eth_call</span> on the DIEM contract, over 5 public RPCs</td><td class="left wrap-ok"><span class="mono">totalSupply()</span> and <span class="mono">totalStaked()</span> — counts only, never a price. The last good read is kept in D1 and served marked stale if every RPC fails.</td></tr>
</tbody></table></div>
</section>
<section class="panel" id="matching">
<h2 style="margin-top:0">Matching and the blend</h2>
<ul class="tiny">
<li><b>Same model across venues.</b> Ids are normalized: the vendor prefix (before the last <span class="mono">/</span>) is stripped, a <span class="mono">:variant</span> suffix split off, dots/underscores/spaces turned into dashes, and only letters and digits compared. An exact match wins, then a vendor-prefix match. An <span class="mono">e2ee-</span> model never matches its plain twin.</li>
<li><b>Blended price.</b> <span class="mono">0.75 × input + 0.25 × output</span>, USD per 1M tokens. Input and output are always shown separately too; the blend is one stated assumption, so a different mix can move the winner.</li>
<li><b>Cheapest place.</b> The lowest blended price among the venues that price the model on that read (Venice, OpenRouter, AntSeed, DeepInfra, Surplus); ties keep the earlier listed venue. A Surplus live spot ask counts only when the spot market was read. DeepInfra is a posted list price, like Venice, OpenRouter and AntSeed. <span class="mono">cheapest</span> compares posted list prices plus the Surplus <i>trusted</i> spot ask; the lower Surplus live spot <i>best</i> ask (any seller) is in <span class="mono">cheapest_including_spot</span> (source <span class="mono">surplus-spot</span>), which is the field to read when a spot ask could be cheaper. That best ask is live and may not be fillable at the size you want. The <i>ranked</i> cheapest list (<span class="mono">/api/cheapest</span> and <span class="mono">cheapest_models</span>) is narrower: it ranks on posted venue list prices only — see the rank bullet below.</li>
<li><b>Gap.</b> How far the priciest priced venue sits above the cheapest, as a % of the priciest, on the blend. A model needs at least two priced venues to have a gap. A free ($0) offer is a free offer, never a price to compare.</li>
<li><b>Free rows.</b> Models whose only offers are $0 are listed apart and kept out of cheapest and gap.</li>
</ul>
</section>
<section class="panel" id="coverage">
<h2 style="margin-top:0">Coverage rules — what the daily brief and the changes page will claim</h2>
<p class="sub">Two gates in series, decided after a hand-typed post once said prices “doubled” on a day they halved. The brief is computed from the two latest <b>stored</b> UTC-day snapshots and nothing else.</p>
<ul class="tiny">
<li><b>Gate 1 — per-row presence, always on.</b> A model may be <b>named</b> as a price change only when its row is present in both stored days. The direction word printed beside a move is read from that move's own old → new pair: <span class="mono">new &lt; old</span> → cut (halved at half or less), <span class="mono">new &gt; old</span> → raised (doubled at twice or more); equal prices or a missing side is not a change.</li>
<li><b>Gate 2 — overlap share, 90% of the smaller day.</b> The share gates only the aggregate: the day's total change count, the by-venue split, the dominant-venue claim and the gap. At 90% or above they show with the dropped-row count beside them. Below 90% the day is <b>low coverage</b>: those counts are not reported (<span class="mono">null</span>, never 0) and the gap is suppressed; the page keeps every row-backed change listed and says the day total is not reported.</li>
<li><b>Unmeasurable coverage</b> (a day missing or with no rows) is <span class="mono">null</span> — never 0%, never a 100% claim — and gates the aggregate off.</li>
<li><b>Direction words are checked.</b> <span class="mono">checkTextAgainstBrief</span> refuses any text whose direction word or price the stored diff does not support; the daily post's text is only posted when that check passes.</li>
<li><b>A flat row is not fresh evidence.</b> The day's snapshot is one read, written whole, so a price can sit unchanged for days. For every (model, source) row priced on the day shown, <span class="mono">last_changed</span> is the most recent stored day its price differed from the previous stored day that held it; <span class="mono">days_flat</span> counts the stored days since, and a flat row prints <b>unchanged since &lt;day&gt;</b> on <a href="/changes">/changes</a> and carries <span class="mono">unchanged_since</span> in <span class="mono">last_changed.rows</span> on <a href="/api/changes" class="mono">/api/changes</a>. A stored day with no price for that source is skipped, never counted as a change, and a row with no earlier stored day has <span class="mono">last_changed: null</span> — nothing to compare against.</li>
</ul>
</section>
<section class="panel" id="honesty">
<h2 style="margin-top:0">What the board will not claim</h2>
<ul class="tiny">
<li><b>Null, never zero.</b> A failed read is <span class="mono">null</span> (or “unavailable” on a page), never 0. A source that did not answer on a read leaves its column empty and is named in the error banner.</li>
<li><b>A listing is not a sale.</b> An AntSeed listing is what a seller advertises; a seller's revenue is what buyers settled to it on-chain, not a count of outside buyers and not who the buyer was.</li>
<li><b>Spot asks vary.</b> A Surplus spot ask is a live spot market that varies per offer; its reference price is the listed one. The seller counts keep their upstream names: <span class="mono">sellers_this_model</span> (num_sellers, sellers on this model), <span class="mono">seller_count</span> and <span class="mono">healthy_seller_count</span> (counted per provider, so it can be higher — it is not a subset of the sellers on the model). The <span class="mono">depth</span> fields (total_cap, discounted_liquidity_raw, discounted_liquidity_offer_count, uncapped_discounted_offer_count) are raw upstream figures, not a fillable quote: this endpoint publishes no per-offer remaining size. Surplus's docs state no unit for total_cap or discounted_liquidity_raw (prices on that endpoint are micro-dollars per 1M tokens), so they are published as raw numbers, never read as USD — v25 renamed the upstream <span class="mono">discounted_liquidity_usd</span> to <span class="mono">discounted_liquidity_raw</span> for that reason.</li>
<li><b>Ranked by posted venue list price.</b> The cheapest list and <span class="mono">cheapest_models</span> rank models by the cheapest <i>posted venue list price</i> across Venice, OpenRouter, DeepInfra and the Surplus reference price list (lowest provider listed), sorted on the unrounded blended price so close ranks never swap on rounding. AntSeed's cheapest seller offer is one seller's offer, not a venue list price: it stays in the <span class="mono">antseed</span> column and in its own <span class="mono">antseed_offer</span> field <span class="mono">{seller, input, output, blend}</span>, labeled as one seller's offer (not fillable or verified), and is never the rank key. A Surplus live spot ask is a per-offer ask, not a list price: it rides in its own <span class="mono">spot_ask</span> field and never moves a model up the list.</li>
<li><b>Counts only for DIEM.</b> Supply, staked and their share — never a price. Nothing here is investment advice.</li>
<li><b>Freshness per source.</b> Each venue carries its own read time; the oldest read used in a match is shown, and a source served from the last good read is flagged stale with its age.</li>
</ul>
</section>
<section class="panel" id="how">
<h2 style="margin-top:0">How it runs</h2>
<ul class="tiny">
<li>One snapshot per UTC day is stored (D1 table <span class="mono">snapshots</span>), with the day's price index row (<span class="mono">price_index</span>) and the day's change count (<span class="mono">daily_changes</span>), written by a daily job at 00:05 UTC — or by the first request of the day if the job has not run.</li>
<li>The daily brief reads only those stored snapshots; the live pages read the live board (cached for 10 minutes; <span class="mono">?fresh=1</span> bypasses the cache).</li>
<li>Machine-readable: <a href="/api-docs">/api-docs</a> · <a href="/llms.txt">/llms.txt</a> · MCP at <span class="mono">POST /mcp</span> (<a href="/mcp">install page</a>) · the board's own traffic at <a href="/api/usage" class="mono">/api/usage</a>.</li>
<li>Source of the code: <a href="https://github.com/automato-live/price-board">github.com/automato-live/price-board</a> · board origin: <span class="mono">${esc(base)}</span>.</li>
</ul>
</section>
${jobsPanel()}
</main>`;
  return pageShell({
    title: 'About, methods and sources — inference price board',
    description: 'How the inference price board reads Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, how it matches models, the blend, the coverage rules and what it will never claim.',
    active: 'about',
    trail: [{ label: 'About' }],
    fetchedAt,
    body,
    noSearchScript: true,
  });
}
