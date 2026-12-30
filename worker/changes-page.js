// worker/changes-page.js — GET /changes: one server-rendered, mobile-first page listing every
// price change per UTC day across the stored daily snapshots (Venice, OpenRouter, AntSeed, DeepInfra, Surplus).
// No client script and no external assets. A day with no price change says "no changes"; a source
// that was not read on both days says "unavailable", never 0.
// v17: rendered inside the site's shared shell (sticky nav, breadcrumbs, footer, design tokens).

import { pageShell, esc as xesc } from './site.js';
import { SPOT_NOTE } from './lib.js';
const when = (iso) => String(iso ?? '').replace('T', ' ').slice(0, 16);
const pctTxt = (n) => (typeof n === 'number' && Number.isFinite(n) ? `${n > 0 ? '+' : ''}${Math.round(n * 10) / 10}%` : '—');

/** USD per 1M tokens, more decimals for a small price and never padded past 2. null -> '—'. */
const p1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  const d = abs === 0 ? 2 : abs < 0.01 ? 5 : abs < 1 ? 4 : 2;
  let s = v.toFixed(d);
  if (s.includes('.')) s = s.replace(/(\.\d\d\d*?)0+$/, '$1');
  return `$${s}`;
};
const signedP1m = (n) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  return `${v > 0 ? '+' : v < 0 ? '-' : ''}${p1m(Math.abs(v))}`;
};

const SOURCE_LABEL = { venice: 'Venice', openrouter: 'OpenRouter', antseed: 'AntSeed', deepinfra: 'DeepInfra', surplus: 'Surplus' };



const tile = (k, v, n = '') => `<div class="tile"><div class="k">${xesc(k)}</div><div class="v">${xesc(v)}</div>${n ? `<div class="n">${xesc(n)}</div>` : ''}</div>`;

/**
 * GET /changes page.
 *  day     the UTC day being shown (the snapshot day)
 *  days    every stored snapshot day, newest first
 *  view    the dayChanges() result for `day` (see stats.js)
 *  requested  the ?date= value as asked for (null when none), so an unknown day can be named
 */
export function changesPageHtml({ origin = '', fetchedAt = null, day = null, days = [], view = null, requested = null } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const v = view ?? {};
  const c = v.counts ?? { changes: 0, models: 0, rose: 0, cut: 0, added: 0, removed: 0 };
  const list = Array.isArray(v.changes) ? v.changes : [];
  const bySource = v.by_source ?? {};
  const dayList = Array.isArray(days) ? days : [];
  const idx = dayList.indexOf(day);
  const newer = idx > 0 ? dayList[idx - 1] : null;
  const older = idx >= 0 && idx + 1 < dayList.length ? dayList[idx + 1] : null;
  const readAt = fetchedAt ?? null;

  // the day selector: the stored days as links, the shown day marked
  const dayLinks = dayList.length
    ? `<div class="daybar" id="days">${dayList.slice(0, 30).map((d) => (d === day
      ? `<span class="cur">${xesc(d)}</span>`
      : `<a href="/changes?date=${encodeURIComponent(d)}">${xesc(d)}</a>`)).join('')}</div>`
    : '<p class="muted">No daily snapshot is stored yet, so there is no day to show.</p>';

  const navBits = [];
  if (older) navBits.push(`<a href="/changes?date=${encodeURIComponent(older)}">← ${xesc(older)}</a>`);
  if (newer) navBits.push(`<a href="/changes?date=${encodeURIComponent(newer)}">${xesc(newer)} →</a>`);

  // per-source counts: a source that was not read on both days says unavailable, never 0; on a
  // low-coverage day the count is an aggregate and says "not reported" (null, never 0)
  const sourceRows = Object.keys(SOURCE_LABEL).map((src) => {
    const s = bySource[src] ?? { changes: null, compared: false, unavailable: 'not compared' };
    const n = s.compared
      ? (s.changes === null || s.changes === undefined ? '<span class="pill warn">not reported</span>' : String(s.changes))
      : '<span class="pill warn">unavailable</span>';
    const note = s.compared
      ? (s.changes === null || s.changes === undefined ? xesc(s.unavailable ?? 'not reported: low coverage for this day pair') : (s.changes === 0 ? 'no changes' : ''))
      : xesc(s.unavailable ?? 'not compared');
    return `<tr><td class="left">${xesc(SOURCE_LABEL[src])}</td><td>${n}</td><td class="left tiny muted">${note}</td></tr>`;
  }).join('');

  const head = v.against_day
    ? `against ${xesc(v.against_day)}`
    : (v.compared ? 'against the previous stored day' : 'no earlier stored day');

  const rows = list.length
    ? `<div class="scroll"><table id="changes-table"><thead><tr><th>#</th><th class="left">Model</th><th class="left">Source</th><th class="left">Field</th><th>Old $/1M</th><th>New $/1M</th><th>Change</th><th>%</th><th class="left">Direction</th></tr></thead><tbody>${list.map((m, i) => `<tr><td>${i + 1}</td><td class="left"><a href="/m/${encodeURIComponent(m.slug)}">${xesc(m.name ?? m.slug)}</a></td><td class="left">${xesc(SOURCE_LABEL[m.source] ?? m.source ?? '—')}${m.spot ? ' <span class="pill warn">spot</span>' : ''}</td><td class="left">${xesc(m.field ?? '—')}</td><td>${xesc(p1m(m.from))}</td><td>${xesc(p1m(m.to))}</td><td>${xesc(signedP1m(m.delta_usd))}</td><td>${xesc(pctTxt(m.pct))}</td><td class="left"><span class="pill ${m.move === 'rose' ? 'warn' : 'a'}">${xesc(m.move)}</span></td></tr>`).join('')}</tbody></table></div>`
    : `<p class="muted" id="no-changes">${xesc(v.note ?? 'no changes')}</p>`;

  // v20: last-changed per (model, source) row. A flat row (the same price on this day as on the
  // previous stored day) is NOT fresh evidence: it prints "unchanged since <day>" with how many
  // stored days it has held that price. Stalest first, capped at 60 rows on the page.
  const lc = v.last_changed ?? null;
  const lcRows = Array.isArray(lc?.rows) ? lc.rows : [];
  const lcFlat = lcRows.filter((r) => r.unchanged_since);
  const lcChanged = lcRows.filter((r) => r.changed_today);
  const lcNoHist = lcRows.filter((r) => r.last_changed === null);
  const lcCap = 60;
  const unchangedSection = lc ? `<section class="panel" id="unchanged">
  <h2>Unchanged since <span class="pill">${xesc(lcFlat.length)} flat row${lcFlat.length === 1 ? '' : 's'}</span></h2>
  <p class="tiny muted">${xesc(lc.rule ?? 'a flat row prints unchanged since the day its price last changed')}. ${xesc(lc.note ?? '')}</p>
  <div class="tiles">
    ${tile('Rows priced', String(lc.counts?.rows ?? 0), 'model x source on ' + (lc.day ?? day ?? 'this day'))}
    ${tile('Changed this day', String(lc.counts?.changed_today ?? 0), 'differs from the previous stored day')}
    ${tile('Flat', String(lc.counts?.flat ?? 0), 'same price as the previous stored day')}
    ${tile('No earlier day', String(lc.counts?.no_history ?? 0), 'nothing to compare against')}
  </div>
  ${lcFlat.length
    ? `<div class="scroll"><table id="unchanged-table"><thead><tr><th class="left">Model</th><th class="left">Source</th><th>In $/1M</th><th>Out $/1M</th><th class="left">Unchanged since</th><th>Stored days</th><th>Days flat</th></tr></thead><tbody>${lcFlat.slice(0, lcCap).map((r) => `<tr><td class="left"><a href="/m/${encodeURIComponent(r.slug)}">${xesc(r.slug)}</a></td><td class="left">${xesc(SOURCE_LABEL[r.source] ?? r.source ?? '—')}${r.source === 'surplus' ? ' <span class="pill warn">spot</span>' : ''}</td><td>${xesc(p1m(r.input))}</td><td>${xesc(p1m(r.output))}</td><td class="left"><span class="pill">unchanged since ${xesc(r.unchanged_since)}</span></td><td>${xesc(String(r.history_days ?? '—'))}</td><td>${xesc(String(r.days_flat ?? '—'))}</td></tr>`).join('')}</tbody></table></div>${lcFlat.length > lcCap ? `<p class="tiny muted">Showing the ${lcCap} stalest of ${xesc(String(lcFlat.length))} flat rows; the full list is in <a href="/api/changes" class="mono">/api/changes</a> under <span class="mono">last_changed.rows</span>.</p>` : ''}`
    : '<p class="muted" id="no-flat">No flat row: every model x source price priced on this day differs from the previous stored day.</p>'}
  <p class="tiny muted">Changed this day: ${xesc(String(lcChanged.length))} row${lcChanged.length === 1 ? '' : 's'} (listed in the table above). No earlier stored day to compare: ${xesc(String(lcNoHist.length))} row${lcNoHist.length === 1 ? '' : 's'}, so no last-changed date is claimed for them. A flat row is not a re-confirmed price: the day is one read, written whole.</p>
</section>` : '';

  const added = (v.added ?? []).length
    ? `<h3>Listed for the first time (${v.added.length})</h3><ul class="tiny">${v.added.slice(0, 40).map((a) => `<li>${xesc(a)}</li>`).join('')}</ul>`
    : '';
  const removed = (v.removed ?? []).length
    ? `<h3>No longer listed (${v.removed.length})</h3><ul class="tiny">${v.removed.slice(0, 40).map((r) => `<li>${xesc(r)}</li>`).join('')}</ul>`
    : '';

  const missingDay = requested && dayList.length && !dayList.includes(day)
    ? `<p class="delta" id="missing-day"><span class="pill warn">no snapshot</span> <span class="tiny muted">No snapshot is stored for ${xesc(requested)}. Pick a stored day below.</span></p>`
    : '';

  // v16: the coverage alarm — how much of the two days was actually compared. The diff is computed
  // only from models matched on both days, so a partial fetch can silently shrink it. Two gates in
  // series (gohort's rule): every row in the table below is row-backed (its model is present in
  // both stored days) and stays listed, but below 90% of the smaller day the day's TOTAL and the
  // gap are not reported (null, never 0) and a banner says so.
  const cov = v.coverage ?? null;
  const lowCov = cov?.alarm === true;
  const covPct = cov && cov.coverage !== null && cov.coverage !== undefined ? Math.round(cov.coverage * 100) : null;
  const covTh = cov && cov.threshold ? Math.round(cov.threshold * 100) : 90;
  const covLine = covPct === null
    ? '<p class="tiny muted" id="coverage">Coverage: not measurable for this day pair (no day total and no gap is reported).</p>'
    : `<p class="tiny muted" id="coverage">Coverage: ${covPct}% (${xesc(cov.overlap)} of ${xesc(cov.smaller_day)} models matched, ${xesc(cov.dropped)} dropped)${cov.added ? `, ${xesc(cov.added)} added` : ''}. Every row listed below is a model present in both stored days. Gap is shown only when at least ${covTh}% of the smaller day's models are matched on both days, and the day total with it.</p>`;
  const covBanner = lowCov
    ? `<p class="delta lowcov" id="low-coverage"><span class="pill bad">low coverage</span> <span class="tiny muted">Coverage ${covPct}% (${xesc(cov.overlap)} of ${xesc(cov.smaller_day)} models matched, ${xesc(cov.dropped)} dropped) is below the ${covTh}% threshold, so the day total is not reported and neither is the gap (no gap: coverage ${covPct}% is below the ${covTh}% threshold). The ${xesc(list.length)} row${list.length === 1 ? '' : 's'} below are each a model present in both stored days, with its own old and new price.</span></p>`
    : '';
  const numOrDash = (n) => (n === null || n === undefined ? '—' : String(n));
  const totalNote = lowCov ? 'day total not reported (low coverage)' : (day ? `for ${day}` : '');
  const gapBlock = (() => {
    const g = v.gap ?? null;
    if (!g) return '';
    if (g.suppressed) {
      return `<p class="tiny muted" id="gap">${xesc(g.reason ?? 'no gap could be measured for this day')}.</p>`;
    }
    if (g.models_with_gap === null || g.models_with_gap === undefined) return '';
    return `<p class="tiny muted" id="gap">Gap: ${xesc(g.models_with_gap)} model${g.models_with_gap === 1 ? '' : 's'} with a gap${g.median_gap_pct !== null && g.median_gap_pct !== undefined ? `, median ${xesc(g.median_gap_pct)}%` : ''}.</p>`;
  })();

  return pageShell({
    title: `Price changes${day ? ` — ${day}` : ''} — price board`,
    description: 'Every inference price change per UTC day across Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence: model, source, old and new price per 1M tokens, % change and direction.',
    active: 'changes',
    trail: [{ label: 'Changes' }],
    fetchedAt: readAt,
    head: `<link rel="alternate" type="application/atom+xml" title="Price board changes" href="${xesc(base)}/feed.xml">`,
    body: `<main class="wrap">
<header class="pagehead">
  <h1>Price changes${day ? ` — ${xesc(day)}` : ''}</h1>
  <p class="sub">Every price change stored for the day across Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, USD per 1M tokens, input and output listed separately. Read at ${xesc(when(readAt))} UTC${day ? ` · ${head}` : ''}. No key, no client script.</p>
</header>

<section class="panel" id="day">
  <h2>The day</h2>
  ${missingDay}
  ${covBanner}
  <div class="tiles">
    ${tile('Price changes', numOrDash(c.changes), totalNote)}
    ${tile('Models changed', numOrDash(c.models), lowCov ? 'day total not reported' : 'distinct models')}
    ${tile('Rose', numOrDash(c.rose), lowCov ? 'day total not reported' : 'higher price')}
    ${tile('Cut', numOrDash(c.cut), lowCov ? 'day total not reported' : 'lower price')}
  </div>
  <p class="tiny muted">${v.note ? `${xesc(v.note)}. ` : ''}${v.against_day ? `Compared against ${xesc(v.against_day)}.` : 'Nothing earlier to compare against yet.'}</p>
  ${covLine}
  ${gapBlock}
  ${navBits.length ? `<div class="daybar">${navBits.join(' ')}</div>` : ''}
  <h3>Stored days</h3>
  ${dayLinks}
  <p class="tiny muted">A day is stored once per UTC day from the board's daily snapshot (a Cloudflare cron writes it at 00:05 UTC, and the first request of the day does too if the cron has not run). Pick a day above or use <span class="mono">/changes?date=YYYY-MM-DD</span>. Atom: <a href="/feed.xml">/feed.xml</a> · JSON: <a href="/api/changes" class="mono">/api/changes</a>.</p>
</section>

<section class="panel" id="by-source">
  <h2>Changes by source</h2>
  <div class="scroll"><table><thead><tr><th class="left">Source</th><th>Changes</th><th class="left">Note</th></tr></thead><tbody>${sourceRows}</tbody></table></div>
  <p class="tiny muted">A source is counted only when both days held prices from it. A source that was not read on both days is "unavailable", never 0 changes. A Surplus spot ask is a live spot market that varies per offer, so it is compared only when both days read it.</p>
</section>

<section class="panel" id="changes">
  <h2>Every price change${list.length && !lowCov ? ` (${list.length})` : ''}${lowCov ? ` <span class="pill warn">${list.length} row${list.length === 1 ? '' : 's'} on models in both days · day total not reported</span>` : ''}</h2>
  ${rows}
  ${added}
  ${removed}
  <p class="tiny muted">Old and new are USD per 1M tokens. Direction is "rose" or "cut". Each model name links to its page at <span class="mono">/m/&lt;slug&gt;</span>. A failed read is "—" or "unavailable", never 0.</p>
  ${list.some((m) => m.spot === true) ? `<p class="tiny muted" id="spot-note">${xesc(v.spot_note ?? SPOT_NOTE)}</p>` : ''}
</section>

${unchangedSection}

<section class="panel" id="what">
  <h2>What this is and isn't</h2>
  <ul>
    <li>A change is a stored daily snapshot compared with the previous stored day, the same diff <a href="/api/changes" class="mono">/api/changes</a> and <a href="/feed.xml">/feed.xml</a> serve.</li>
    <li>Input and output are separate rows: a model can have a rose input and a cut output on the same day.</li>
    <li>An AntSeed listing is what a seller advertises, not a sale. A Surplus spot ask is a live spot market that varies per offer.</li>
    <li>Nothing here is investment advice.</li>
  </ul>
</section>
</main>`,
    noSearchScript: true,
  });
}
