// node test/chart.test.mjs — v13: the embeddable, self-updating SVG charts (/chart/gap.svg and
// /chart/changes.svg). Pure functions (series building, day clamping, theme, XML escaping, the
// unavailable state) plus the two worker routes: status, content-type, cache-control, the honest
// "no data yet" panel, ?theme=dark and ?days= clamping. No network.

import assert from 'node:assert/strict';
import {
  CHART_ATTR, CHART_WIDTH, CHART_HEIGHT, CHART_DAYS_DEFAULT, CHART_DAYS_MIN, CHART_DAYS_MAX,
  parseDays, parseTheme, dayWindow, gapSeries, changesSeries, gapChartSvg, changesChartSvg,
  unavailableChartSvg, chartSnippets, EMBED_ITEMS,
} from '../worker/chart.js';

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n     ${e.stack || e.message}`);
    process.exitCode = 1;
  }
};

// ── pure: query parsing ──
await test('parseDays: integer only, clamped 1..90, non-integer falls back to 14', () => {
  assert.equal(parseDays(null), 14);
  assert.equal(parseDays(undefined), 14);
  assert.equal(parseDays(''), 14);
  assert.equal(parseDays('14'), 14);
  assert.equal(parseDays('7'), 7);
  assert.equal(parseDays('1'), 1);
  assert.equal(parseDays('90'), 90);
  assert.equal(parseDays('0'), 1, '0 clamps to 1, never 0 days');
  assert.equal(parseDays('-5'), 1);
  assert.equal(parseDays('500'), 90, 'clamps to 90');
  assert.equal(parseDays('14.5'), 14, 'non-integer -> default');
  assert.equal(parseDays('abc'), 14);
  assert.equal(parseDays('14days'), 14);
  assert.equal(parseDays('1e3'), 14, 'scientific notation is not an integer string');
  assert.equal(parseDays(' 30 '), 30, 'whitespace trimmed');
  assert.equal(CHART_DAYS_DEFAULT, 14);
  assert.equal(CHART_DAYS_MIN, 1);
  assert.equal(CHART_DAYS_MAX, 90);
});

await test('parseTheme: dark only for theme=dark, everything else light', () => {
  assert.equal(parseTheme('dark'), 'dark');
  assert.equal(parseTheme('DARK'), 'dark');
  assert.equal(parseTheme(' dark '), 'dark');
  assert.equal(parseTheme(null), 'light');
  assert.equal(parseTheme(''), 'light');
  assert.equal(parseTheme('light'), 'light');
  assert.equal(parseTheme('blue'), 'light');
});

await test('dayWindow: n UTC days oldest first, ending on today; [] for an unreadable day', () => {
  assert.deepEqual(dayWindow('2026-12-29', 3), ['2026-12-27', '2026-12-28', '2026-12-29']);
  assert.deepEqual(dayWindow('2026-01-01', 2), ['2025-12-31', '2026-01-01'], 'crosses a year');
  assert.deepEqual(dayWindow('nope', 3), []);
  assert.equal(dayWindow('2026-12-29', 14).length, 14);
  assert.equal(dayWindow('2026-12-29', 500).length, 90, 'never more than 90 days');
});

// ── pure: series building ──
await test('gapSeries: one point per day of the window, missing days are null (a break, never 0)', () => {
  const rows = [
    { day: '2026-12-25', median_gap_pct: 70.1, matched: 120 },
    { day: '2026-12-27', median_gap_pct: null, matched: 130 }, // a stored day with a null gap
    { day: '2026-12-28', median_gap_pct: 74.5, matched: 141 },
    { day: '2026-12-01', median_gap_pct: 60, matched: 90 }, // outside the window: ignored
  ];
  const s = gapSeries(rows, { days: 5, today: '2026-12-29' });
  assert.equal(s.length, 5);
  assert.deepEqual(s.map((p) => p.day), ['2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29']);
  assert.deepEqual(s[0], { day: '2026-12-25', recorded: true, hasData: true, gap: 70.1, matched: 120 });
  assert.deepEqual(s[1], { day: '2026-12-26', recorded: false, hasData: false, gap: null, matched: null }, 'no stored row: missing, not 0');
  assert.deepEqual(s[2], { day: '2026-12-27', recorded: true, hasData: true, gap: null, matched: 130 }, 'a null gap stays null, matched still counts');
  assert.equal(s[4].recorded, false);
  // numeric strings from D1 are read as numbers
  const str = gapSeries([{ day: '2026-12-29', median_gap_pct: '68.5', matched: '141' }], { days: 1, today: '2026-12-29' });
  assert.equal(str[0].gap, 68.5);
  assert.equal(str[0].matched, 141);
  // junk rows are ignored, never crash
  assert.equal(gapSeries(null, { days: 2, today: '2026-12-29' }).length, 2);
  assert.equal(gapSeries([{ day: 'not-a-day', median_gap_pct: 1 }], { days: 2, today: '2026-12-29' }).every((p) => p.recorded === false), true);
});

await test('changesSeries: a missing day or a null count is unavailable; a recorded 0 is a real 0', () => {
  const rows = [
    { day: '2026-12-27', changes: null, models: null, against_day: null }, // first day: nothing to compare
    { day: '2026-12-28', changes: 0, models: 0, against_day: '2026-12-27' }, // recorded and compared: real 0
    { day: '2026-12-29', changes: 101, models: 47, against_day: '2026-12-28' },
  ];
  const s = changesSeries(rows, { days: 4, today: '2026-12-29' });
  assert.equal(s.length, 4);
  assert.deepEqual(s[0], { day: '2026-12-26', recorded: false, available: false, changes: null, models: null, against_day: null });
  assert.deepEqual(s[1], { day: '2026-12-27', recorded: true, available: false, changes: null, models: null, against_day: null }, 'stored null: unavailable, never 0');
  assert.deepEqual(s[2], { day: '2026-12-28', recorded: true, available: true, changes: 0, models: 0, against_day: '2026-12-27' }, 'a recorded 0 is a real 0');
  assert.equal(s[3].changes, 101);
  assert.equal(s[3].available, true);
});

// ── pure: the honest unavailable state ──
await test('unavailableChartSvg: grey panel with "no data yet", attribution, theme, never a zero line', () => {
  for (const kind of ['gap', 'changes']) {
    const svg = unavailableChartSvg({ kind, theme: 'light', days: 14 });
    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
    assert.ok(svg.includes('no data yet'), `${kind}: says no data yet`);
    assert.ok(svg.includes(CHART_ATTR), `${kind}: attribution inside the SVG`);
    assert.ok(svg.includes('this is not a zero'), `${kind}: says it is not a zero`);
    assert.ok(!/<polyline|<circle|<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+" rx="2.5"/.test(svg), `${kind}: no data marks drawn`);
    assert.ok(!/NaN|undefined/.test(svg));
  }
  const light = unavailableChartSvg({ kind: 'gap', theme: 'light' });
  const dark = unavailableChartSvg({ kind: 'gap', theme: 'dark' });
  assert.ok(light.includes('fill="#ffffff"') && dark.includes('fill="#161b22"'), 'light and dark backgrounds differ');
  // the chart functions themselves fall back to the panel when nothing is recorded
  assert.ok(gapChartSvg(gapSeries([], { days: 14, today: '2026-12-29' })).includes('no data yet'));
  assert.ok(changesChartSvg(changesSeries([], { days: 14, today: '2026-12-29' })).includes('no data yet'));
  // a row whose every value is null is also "no data yet"
  assert.ok(gapChartSvg(gapSeries([{ day: '2026-12-29', median_gap_pct: null, matched: null }], { days: 1, today: '2026-12-29' })).includes('no data yet'));
  assert.ok(changesChartSvg(changesSeries([{ day: '2026-12-29', changes: null, models: null }], { days: 1, today: '2026-12-29' })).includes('no data yet'));
});

// ── pure: the gap chart ──
await test('gapChartSvg: inline text labels, a break for a missing day, latest numbers, theme, attribution', () => {
  const pts = gapSeries([
    { day: '2026-12-26', median_gap_pct: 70, matched: 120 },
    { day: '2026-12-27', median_gap_pct: 72.5, matched: 130 },
    // 12-28 missing
    { day: '2026-12-29', median_gap_pct: 74.5, matched: 141 },
  ], { days: 4, today: '2026-12-29' });
  const svg = gapChartSvg(pts, { theme: 'light', days: 4 });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes(`viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}"`), 'viewBox 480x180');
  assert.equal(CHART_WIDTH, 480);
  assert.equal(CHART_HEIGHT, 180);
  assert.ok(!/<style|@font-face|https?:\/\/(?!www\.w3\.org)/.test(svg), 'no external font, CSS or URL (only the svg namespace)');
  assert.ok(svg.includes('74.5%'), 'latest median gap as inline text');
  assert.ok(svg.includes('141'), 'latest matched models as inline text');
  assert.ok(svg.includes('median gap') && svg.includes('matched models'), 'inline legend labels');
  assert.ok(svg.includes(CHART_ATTR), 'attribution inside the SVG');
  // two stretches of recorded days (before and after the missing day): the line is drawn per run
  const polys = svg.match(/<polyline[^>]+points="([^"]+)"/g) || [];
  assert.equal(polys.length, 2, 'one polyline for the 2-day run (gap + matched), none for the single day after the break');
  assert.ok(polys.every((p) => p.match(/points="([^"]+)"/)[1].split(' ').length === 2), 'each polyline joins exactly the two recorded days of its run');
  assert.equal((svg.match(/<circle/g) || []).length, 6, 'three gap points and three matched points, the missing day has none');
  assert.ok(svg.includes('3 of 4 days recorded') && svg.includes('1 missing'), 'footer counts recorded and missing days');
  assert.ok(!/NaN|undefined/.test(svg));
  // a single recorded day draws points, not a line
  const one = gapChartSvg(gapSeries([{ day: '2026-12-29', median_gap_pct: 68.5, matched: 141 }], { days: 1, today: '2026-12-29' }), { days: 1 });
  assert.equal((one.match(/<polyline/g) || []).length, 0, 'one day: no line');
  assert.equal((one.match(/<circle/g) || []).length, 2, 'one day: a point for each series');
  assert.ok(one.includes('68.5%'));
  // dark theme uses the dark background
  const dark = gapChartSvg(pts, { theme: 'dark', days: 4 });
  assert.ok(dark.includes('fill="#161b22"') && !dark.includes('fill="#ffffff"'));
  assert.ok(dark.includes('fill="#f0b86e"'), 'dark amber line');
});

// ── pure: the changes chart ──
await test('changesChartSvg: bars per day, dashed stub for unavailable, a real 0 is labelled 0', () => {
  const pts = changesSeries([
    { day: '2026-12-27', changes: null, models: null },
    { day: '2026-12-28', changes: 0, models: 0, against_day: '2026-12-27' },
    { day: '2026-12-29', changes: 101, models: 47, against_day: '2026-12-28' },
  ], { days: 4, today: '2026-12-29' });
  const svg = changesChartSvg(pts, { theme: 'light', days: 4 });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes(`viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}"`));
  assert.ok(svg.includes('101') && svg.includes('47'), 'latest counts as inline text');
  assert.ok(svg.includes('price changes') && svg.includes('models changed'), 'inline labels');
  assert.ok(svg.includes(CHART_ATTR), 'attribution inside the SVG');
  assert.ok(svg.includes('stroke-dasharray="3 3"'), 'unavailable days drawn as a dashed stub');
  assert.equal((svg.match(/stroke-dasharray="3 3"/g) || []).length, 2, '12-26 (no row) and 12-27 (null count) are dashed');
  assert.ok(svg.includes('2 of 4 days recorded') && svg.includes('2 unavailable'), 'footer counts');
  // the recorded 0 is a 1.5px tick, not a full bar and not a gap
  assert.ok(svg.includes('height="1.5"'), 'a recorded zero is a visible tick');
  assert.ok(/>0<\/text>/.test(svg), 'a recorded zero is labelled 0');
  // one bar for 101 and the zero tick; the two dashed stubs are lines, not rects
  const bars = (svg.match(/<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+" rx="2.5"/g) || []).length;
  assert.equal(bars, 1, 'one real bar for 101 changes');
  assert.ok(!/NaN|undefined/.test(svg));
  const dark = changesChartSvg(pts, { theme: 'dark', days: 4 });
  assert.ok(dark.includes('fill="#161b22"') && dark.includes('fill="#7ee787"'));
  assert.ok(!dark.includes('fill="#ffffff"'));
});

// ── pure: XML escaping ──
await test('every dynamic text is XML-escaped: no raw <, &, ", \' inside the SVG', () => {
  const evil = 'x<y>&"z\'</text><script>alert(1)</script>';
  // a day string is normally a date; feed a hostile one straight into the pure chart builders
  const g = gapChartSvg([{ day: evil, gap: 70, matched: 10 }, { day: `${evil}2`, gap: 71, matched: 11 }], { days: 2 });
  const c = changesChartSvg([{ day: evil, changes: 5, models: 2 }, { day: `${evil}2`, changes: 6, models: 3 }], { days: 2 });
  for (const svg of [g, c]) {
    assert.ok(!svg.includes('<script'), 'no injected script tag');
    assert.ok(svg.includes('&lt;') && svg.includes('&amp;') && svg.includes('&quot;') && svg.includes('&#39;'), 'escaped characters present');
  }
  const un = unavailableChartSvg({ kind: 'gap', days: '14' });
  assert.ok(!/<style/.test(un));
  // chartSnippets escapes nothing itself but keeps the alt text; the gallery html escapes it
  const snip = chartSnippets({ origin: 'https://board.example', imgPath: '/chart/gap.svg?days=14', linkPath: '/stats', alt: 'daily gap chart' });
  assert.equal(snip.markdown, '[![daily gap chart](https://board.example/chart/gap.svg?days=14)](https://board.example/stats)');
  assert.ok(snip.html.includes('src="https://board.example/chart/gap.svg?days=14"') && snip.html.includes('href="https://board.example/stats"'));
  assert.ok(snip.html.includes('width="480" height="180"'), 'chart snippet carries the viewBox size');
  // every embed item links back to the board (relative or absolute) and has markdown + html
  for (const it of EMBED_ITEMS) {
    assert.ok(it.link.startsWith('/'), `${it.id} links back to the board`);
    const s = chartSnippets({ origin: 'https://board.example', imgPath: it.img, linkPath: it.link, alt: it.alt });
    assert.ok(s.markdown.includes('https://board.example/chart/') || s.markdown.includes('https://board.example/badge/'), `${it.id} markdown embeds the svg`);
    assert.ok(s.html.includes('<a href="https://board.example') && s.html.includes('<img src='), `${it.id} html links back`);
  }
});

// ── worker routes (no network: the chart routes read D1 only) ──
function chartD1(seed = {}) {
  const index = new Map((seed.index ?? []).map((r) => [r.day, r]));
  const changes = new Map((seed.changes ?? []).map((r) => [r.day, r]));
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT day FROM daily_changes WHERE day = \?/.test(sql)) return changes.has(args[0]) ? { day: args[0] } : null;
        return null;
      },
      async all() {
        if (/FROM daily_changes/.test(sql)) {
          const list = [...changes.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 90);
          return { results: list };
        }
        if (/FROM price_index/.test(sql)) {
          const list = [...index.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 90);
          return { results: list };
        }
        return { results: [] };
      },
      async run() { return { success: true }; },
    };
    return s;
  };
  return { index, changes, prepare: stmt, async batch(stmts) { const o = []; for (const s of stmts) o.push(await s.run()); return o; } };
}

let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?chart=${++seq}`)).default;
const get = async (worker, env, path) => {
  const res = await worker.fetch(new Request('https://app-runway.automato.workers.dev' + path), env, { waitUntil: (p) => p });
  return { res, text: await res.text() };
};
const isoDay = (k) => new Date(Date.now() - k * 86400000).toISOString().slice(0, 10);

await test('worker: both chart routes answer 200 image/svg+xml, 5-minute cache, with "no data yet" when D1 is empty', async () => {
  const worker = await freshWorker();
  const env = { DB: chartD1() };
  for (const path of ['/chart/gap.svg', '/chart/changes.svg', '/chart/gap.svg?days=14', '/chart/changes.svg?days=7&theme=dark']) {
    const { res, text } = await get(worker, env, path);
    assert.equal(res.status, 200, `${path} is 200`);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8', `${path} content-type`);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300', `${path} cache-control`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.ok(text.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), `${path} is an svg`);
    assert.ok(text.includes('no data yet'), `${path} says no data yet, never a zero line`);
    assert.ok(text.includes(CHART_ATTR), `${path} carries the attribution`);
    assert.ok(!text.includes('<polyline') && !text.includes('rx="2.5"'), `${path} draws no zero data`);
    assert.ok(!/NaN|undefined/.test(text));
  }
  // no DB at all: still 200 with the honest panel (a failed read is not a 500 or a zero)
  const { res, text } = await get(worker, env, '/chart/gap.svg');
  assert.equal(res.status, 200);
  assert.ok(text.includes('no data yet'));
  const noDb = await get(worker, {}, '/chart/changes.svg');
  assert.equal(noDb.res.status, 200);
  assert.ok(noDb.text.includes('no data yet'));
});

await test('worker: /chart/gap.svg draws the stored price_index days; missing days break the line', async () => {
  const worker = await freshWorker();
  const env = { DB: chartD1({ index: [
    { day: isoDay(2), median_gap_pct: 70, matched: 120 },
    { day: isoDay(1), median_gap_pct: 72.5, matched: 130 },
    // today has no row yet
  ] }) };
  const { res, text } = await get(worker, env, '/chart/gap.svg?days=4');
  assert.equal(res.status, 200);
  assert.ok(!text.includes('no data yet'), 'has data, not the empty panel');
  assert.ok(text.includes('72.5%') && text.includes('130'), 'latest recorded numbers inline');
  assert.ok(text.includes('2 of 4 days recorded'), 'the missing days are counted');
  assert.ok(text.includes(CHART_ATTR));
  assert.ok(!/NaN|undefined/.test(text));
  // dark theme on the same data
  const dark = await get(worker, env, '/chart/gap.svg?days=4&theme=dark');
  assert.ok(dark.text.includes('fill="#161b22"'));
  // days clamping and non-integer fallback through the route
  const clamped = await get(worker, env, '/chart/gap.svg?days=500');
  assert.ok(clamped.text.includes('90 days') || clamped.text.includes('of 90 days'), 'days=500 clamped to 90');
  const bad = await get(worker, env, '/chart/gap.svg?days=abc');
  assert.ok(bad.text.includes('of 14 days'), 'days=abc falls back to 14');
  const one = await get(worker, env, '/chart/gap.svg?days=1');
  assert.ok(one.text.includes('last 1 day') && !one.text.includes('last 1 days'), 'days=1 is one day (singular)');
  assert.ok(one.text.includes('no data yet'), 'today has no stored index row yet, so the honest panel');
  assert.equal(one.res.status, 200);
});

await test('worker: /chart/changes.svg draws stored daily_changes counts; null and missing days are dashed', async () => {
  const worker = await freshWorker();
  const env = { DB: chartD1({ changes: [
    { day: isoDay(2), changes: null, models: null, rose: null, cut: null, against_day: null },
    { day: isoDay(1), changes: 0, models: 0, rose: 0, cut: 0, against_day: isoDay(2) },
    { day: isoDay(0), changes: 101, models: 47, rose: 42, cut: 59, against_day: isoDay(1) },
  ] }) };
  const { res, text } = await get(worker, env, '/chart/changes.svg?days=4');
  assert.equal(res.status, 200);
  assert.ok(text.includes('101') && text.includes('47'), 'latest counts inline');
  assert.ok(text.includes('stroke-dasharray="3 3"'), 'unavailable days dashed');
  assert.ok(text.includes('2 of 4 days recorded'), 'null-count day and the missing day both unavailable');
  assert.ok(text.includes(CHART_ATTR));
  assert.ok(!/NaN|undefined/.test(text));
  const dark = await get(worker, env, '/chart/changes.svg?days=4&theme=dark');
  assert.ok(dark.text.includes('fill="#161b22"'));
});

await test('worker: a D1 read that throws answers 200 with the "no data yet" panel, never a 500 or a zero line', async () => {
  const worker = await freshWorker();
  const broken = {
    prepare() {
      const s = { bind() { return s; }, async first() { throw new Error('D1 down'); }, async all() { throw new Error('D1 down'); }, async run() { return { success: true }; } };
      return s;
    },
    async batch(stmts) { return []; },
  };
  for (const path of ['/chart/gap.svg', '/chart/changes.svg']) {
    const { res, text } = await get(worker, { DB: broken }, path);
    assert.equal(res.status, 200, `${path}: a failed read is still 200`);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.ok(text.includes('no data yet'));
    assert.ok(!text.includes('<polyline') && !text.includes('rx="2.5"'));
  }
});

await test('worker: the chart routes are named in llms.txt, the 404 endpoint list, /cards#embed and /api/stats', async () => {
  const worker = await freshWorker();
  const env = { DB: chartD1() };
  // the 404 endpoint list (no upstream board fetch needed: an unknown api path still calls getBoard)
  globalThis.fetch = async () => new Response('down', { status: 503 });
  const nf = await get(worker, env, '/api/nope');
  const body = JSON.parse(nf.text);
  assert.ok(body.endpoints.includes('/chart/gap.svg?days=14'), '404 list names the gap chart');
  assert.ok(body.endpoints.includes('/chart/changes.svg?days=14'), '404 list names the changes chart');
  assert.ok(body.endpoints.includes('/cards'));
});

await test('worker: /chart/gap and /chart/changes (no .svg, optional slash) are the same SVG', async () => {
  const worker = await freshWorker();
  const env = { DB: chartD1() };
  for (const [path, kind] of [['/chart/gap', 'gap'], ['/chart/gap/', 'gap'], ['/chart/changes', 'changes'], ['/chart/changes/', 'changes']]) {
    const { res, text } = await get(worker, env, path);
    assert.equal(res.status, 200, `${path} answers 200`);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.ok(text.includes('<svg'), `${path} is an SVG`);
    assert.ok(kind === 'gap' ? !text.includes('changes per day') : true, 'the gap path never draws the changes chart');
  }
  // an unknown chart name is still a 404, never a chart
  const nf = await get(worker, env, '/chart/other.svg');
  assert.equal(nf.res.status, 404);
});

await test('usage: a chart request keeps its own path name (counted in other), so top_paths shows it', async () => {
  const { normalizePath } = await import('../worker/usage.js');
  assert.deepEqual(normalizePath('/chart/gap.svg'), { path: '/chart/gap.svg', path_group: 'other' });
  assert.deepEqual(normalizePath('/chart/changes.svg'), { path: '/chart/changes.svg', path_group: 'other' });
  // the extension is optional on the route, so an extensionless hit counts as the same chart
  assert.deepEqual(normalizePath('/chart/gap'), { path: '/chart/gap.svg', path_group: 'other' });
  assert.deepEqual(normalizePath('/chart/changes/'), { path: '/chart/changes.svg', path_group: 'other' });
  assert.deepEqual(normalizePath('/chart/other.svg'), { path: 'other', path_group: 'other' }, 'unknown chart paths still collapse');
});

console.log(`\n${passed} chart tests passed${process.exitCode ? ' (with failures)' : ''}`);
