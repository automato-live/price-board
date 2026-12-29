// node test/calculator.test.mjs — v10: the /calculator workload cost calculator.
// Part 1: the pure arithmetic (monthlyBill, venueOffers, cheapestAnywhere, URL params).
// Part 2: the server-rendered page (calculatorPageHtml) — structure, links, no hand-typed prices.
// Part 3: the page's inline script runs in a tiny DOM shim against a sample /api/prices payload:
//         load from ?model=&in=&out=, sort cheapest first, % vs priciest, unavailable never 0,
//         the cheapest-model-anywhere line, presets, and the URL written back on change.

import assert from 'node:assert/strict';
import {
  CALC_DAYS, PRESETS, VENUES, VENUE_LABEL,
  blendedPer1m, monthlyBill, blendedPer1mForWorkload,
  venueOffers, cheapestAnywhere, parseCalcParams, calcParamsString,
  calcClientScript, calculatorPageHtml,
} from '../worker/calculator.js';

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

// ── sample rows shaped like /api/prices (same fields the board serves) ──
const ROWS = [
  {
    slug: 'gemini-4-carbon', name: 'Gemini 4 Carbon', matched: true, free: false,
    venice: { id: 'gemini-4-carbon', input: 5, output: 25, blend: 10 },
    openrouter: { id: 'google/gemini-4-carbon', input: 4, output: 20, blend: 8 },
    antseed: null,
    surplus: {
      reference: { provider: 'venice', input: 5, output: 25, blend: 10 },
      lowest: { provider: 'venice', input: 5, output: 25, blend: 10 },
      spot: { input: 4, output: 20, blend: 8, sellers: 12, spot_market: true, note: 'live spot best ask, varies per offer' },
    },
  },
  {
    slug: 'z-ai-glm-5-3', name: 'GLM 5.3', matched: true, free: false,
    venice: { id: 'z-ai-glm-5-3', input: 1.75, output: 5.5, blend: 2.6875 },
    openrouter: { id: 'z-ai/glm-5.3', input: 1.75, output: 5.5, blend: 2.6875 },
    antseed: { input: 0.2, output: 0.6, blend: 0.3, seller: 'HallPass', paid: true },
    surplus: { reference: { input: 1.75, output: 5.5, blend: 2.6875 }, lowest: { provider: 'openrouter', input: 1.75, output: 5.5, blend: 2.6875 }, spot: { input: 0.5, output: 2, blend: 0.875, sellers: 40, spot_market: true } },
  },
  {
    slug: 'venice-uncensored-1-2', name: 'Venice Uncensored', matched: false, free: false,
    venice: { id: 'venice-uncensored-1-2', input: 0.5, output: 2, blend: 0.875 },
    openrouter: null, antseed: null, surplus: null,
  },
  {
    // a partially unavailable row: AntSeed has an input price but no output, and Surplus has no spot
    slug: 'partial-model', name: 'Partial Model', matched: true, free: false,
    venice: { id: 'partial-model', input: null, output: null, blend: null },
    openrouter: { id: 'x/partial-model', input: 2, output: 8, blend: 3.5 },
    antseed: { input: 0.1, output: null, blend: null, seller: 'X', paid: true },
    surplus: { reference: null, lowest: null, spot: null },
  },
  {
    // a free listing: not a priced offer, never counted in cheapest anywhere
    slug: 'free-giveaway-model', name: 'free-giveaway-model', matched: true, free: true,
    venice: null, openrouter: null, antseed: { input: 0, output: 0, blend: 0, seller: 'FreeOnly', paid: false }, surplus: null,
  },
];

// ── Part 1: the arithmetic ──

await test('monthlyBill: (in $/1M x in M/day + out $/1M x out M/day) x 30 days, null for unavailable', () => {
  // gemini 4 carbon on Venice: 5 in / 25 out, chat agent 2M in / 0.3M out per day
  assert.equal(monthlyBill(5, 25, 2, 0.3), (5 * 2 + 25 * 0.3) * 30); // 525
  assert.equal(monthlyBill(5, 25, 2, 0.3), 525);
  // coding agent 20M in / 2M out on Venice: (100 + 50) * 30 = 4500
  assert.equal(monthlyBill(5, 25, 20, 2), 4500);
  // an unavailable side is null, never 0
  assert.equal(monthlyBill(null, 25, 2, 0.3), null);
  assert.equal(monthlyBill(5, null, 2, 0.3), null);
  assert.equal(monthlyBill(5, 25, null, 0.3), null);
  assert.equal(monthlyBill(5, 25, -1, 0.3), null);
  assert.equal(monthlyBill(0, 0, 2, 0.3), 0, 'a genuine $0 price is $0, not unavailable');
  assert.equal(CALC_DAYS, 30);
});

await test('blendedPer1m / blendedPer1mForWorkload: the board blend (0.75 in + 0.25 out) and the workload mix', () => {
  assert.equal(blendedPer1m(5, 25), 10);
  assert.equal(blendedPer1m(4, 20), 8);
  assert.equal(blendedPer1m(null, 20), null);
  assert.equal(blendedPer1m(4, undefined), null);
  assert.equal(blendedPer1m(-1, 2), null);
  // the workload blend: (inM*in + outM*out)/(inM+outM)
  assert.equal(blendedPer1mForWorkload(5, 25, 2, 0.3), Math.round(((2 * 5 + 0.3 * 25) / 2.3) * 1e6) / 1e6);
  assert.equal(blendedPer1mForWorkload(5, 25, 0, 0), null);
  assert.equal(blendedPer1mForWorkload(null, 25, 2, 0.3), null);
});

await test('venueOffers: every venue that prices the row, cheapest first, % vs priciest, unavailable last (never 0)', () => {
  const v = venueOffers(ROWS[0], 2, 0.3); // gemini 4 carbon
  // Venice 5/25 -> $525; OpenRouter 4/20 -> $420; Surplus reference 5/25 -> $525; Surplus spot 4/20 -> $420
  const avail = v.offers.filter((o) => o.available);
  assert.deepEqual(avail.map((o) => o.venue).sort(), ['openrouter', 'surplus', 'surplus_spot', 'venice']);
  assert.deepEqual(avail.map((o) => o.bill), [420, 420, 525, 525]);
  assert.equal(v.cheapest.bill, 420);
  assert.equal(v.priciest.bill, 525);
  assert.equal(v.gap_pct, 20, '(525 - 420) / 525 = 20%');
  assert.equal(v.priced_venues, 4);
  // sorted cheapest first, priciest last
  const bills = v.offers.filter((o) => o.available).map((o) => o.bill);
  assert.deepEqual(bills, [...bills].sort((a, b) => a - b), 'sorted cheapest first');
  // the priciest venue has diff 0; the cheapest has the full gap
  const venice = v.offers.find((o) => o.venue === 'venice');
  assert.equal(venice.diff_pct, 0);
  const or = v.offers.find((o) => o.venue === 'openrouter');
  assert.equal(or.diff_pct, 20);
  // spot is flagged
  assert.equal(v.offers.find((o) => o.venue === 'surplus_spot').spot, true);
  // antseed has no listing for this model: it is not in offers at all (no fake 0 row)
  assert.equal(v.offers.some((o) => o.venue === 'antseed'), false);
});

await test('venueOffers: a partial price (input only) is unavailable, sorted last, never $0', () => {
  const v = venueOffers(ROWS[3], 2, 0.3); // partial-model
  const ant = v.offers.find((o) => o.venue === 'antseed');
  assert.ok(ant, 'antseed is listed (it has a listing)');
  assert.equal(ant.available, false);
  assert.equal(ant.bill, null);
  assert.equal(ant.input, 0.1);
  assert.equal(ant.output, null);
  const ven = v.offers.find((o) => o.venue === 'venice');
  assert.equal(ven.available, false, 'a null/null Venice entry is unavailable, not $0');
  // OpenRouter is the only priced venue: no gap, no priciest
  assert.equal(v.priced_venues, 1);
  assert.equal(v.cheapest.venue, 'openrouter');
  assert.equal(v.cheapest.bill, (2 * 2 + 0.3 * 8) * 30);
  assert.equal(v.priciest, null);
  assert.equal(v.gap_pct, null);
  // the unavailable venues are sorted after every available one
  const firstUnavail = v.offers.findIndex((o) => !o.available);
  assert.ok(v.offers.slice(firstUnavail).every((o) => !o.available), 'unavailable venues are last');
  assert.ok(v.offers.slice(0, firstUnavail).every((o) => o.available));
});

await test('venueOffers: a single priced venue has no priciest and no gap; a free row has no venue priced', () => {
  const v = venueOffers(ROWS[2], 2, 0.3); // venice only
  assert.equal(v.priced_venues, 1);
  assert.equal(v.priciest, null);
  assert.equal(v.gap_pct, null);
  assert.equal(v.offers.length, 1);
  assert.equal(v.offers[0].venue, 'venice');
  assert.equal(v.offers[0].diff_pct, null, 'no priciest to differ from');
  const f = venueOffers(ROWS[4], 2, 0.3); // free row: antseed paid:false -> not an offer
  assert.equal(f.offers.length, 0);
  assert.equal(f.cheapest, null);
  assert.equal(f.priced_venues, 0);
});

await test('cheapestAnywhere: the cheapest model for the same workload across every priced row; free rows never counted', () => {
  const a = cheapestAnywhere(ROWS, 2, 0.3);
  // GLM 5.3 on AntSeed: 0.2/0.6 -> (0.4 + 0.18) * 30 = 17.4
  assert.equal(a.best.slug, 'z-ai-glm-5-3');
  assert.equal(a.best.venue, 'antseed');
  assert.equal(a.best.bill, 17.4);
  assert.equal(a.compared, 4, 'gemini, glm, uncensored, partial (free row skipped)');
  // a different workload: coding agent 20M in / 2M out
  const b = cheapestAnywhere(ROWS, 20, 2);
  assert.equal(b.best.slug, 'z-ai-glm-5-3');
  assert.equal(b.best.venue, 'antseed');
  assert.equal(b.best.bill, (0.2 * 20 + 0.6 * 2) * 30); // 156
  // empty board: null, never a fake 0
  const e = cheapestAnywhere([], 2, 0.3);
  assert.equal(e.best, null);
  assert.equal(e.compared, 0);
  // a board of only free rows: null
  const f = cheapestAnywhere([ROWS[4]], 2, 0.3);
  assert.equal(f.best, null);
});

await test('parseCalcParams / calcParamsString: ?model=&in=&out= round-trip; missing or bad values are null, never 0', () => {
  assert.deepEqual(parseCalcParams('?model=gemini-4-carbon&in=2&out=0.3'), { model: 'gemini-4-carbon', inM: 2, outM: 0.3 });
  assert.deepEqual(parseCalcParams('model=z-ai-glm-5-3&in=20&out=2'), { model: 'z-ai-glm-5-3', inM: 20, outM: 2 });
  assert.deepEqual(parseCalcParams('?in=0&out=0'), { model: null, inM: 0, outM: 0 }, 'a real 0 is kept as 0');
  assert.deepEqual(parseCalcParams(''), { model: null, inM: null, outM: null });
  assert.deepEqual(parseCalcParams('?in=abc&out=-3'), { model: null, inM: null, outM: null }, 'bad numbers are null, never 0');
  assert.deepEqual(parseCalcParams('?model=&in=1.5&out='), { model: null, inM: 1.5, outM: null });
  assert.equal(calcParamsString({ model: 'gemini-4-carbon', inM: 2, outM: 0.3 }), '?model=gemini-4-carbon&in=2&out=0.3');
  assert.equal(calcParamsString({ model: 'a b', inM: 1.23456, outM: 0 }), '?model=a+b&in=1.2346&out=0');
  assert.equal(calcParamsString({ model: null, inM: null, outM: null }), '');
  // round-trip
  const p = parseCalcParams(calcParamsString({ model: 'gemini-4-carbon', inM: 2, outM: 0.3 }));
  assert.deepEqual(p, { model: 'gemini-4-carbon', inM: 2, outM: 0.3 });
});

// ── Part 2: the server-rendered page ──

const html = calculatorPageHtml({ origin: 'https://app-price-board.example', fetchedAt: '2026-12-29T10:00:00.000Z', modelCount: 4 });

await test('calculatorPageHtml: one inline script, no external assets, structural tags balance', () => {
  const scripts = [...html.matchAll(/<script[^>]*>/g)];
  assert.equal(scripts.length, 1, 'exactly one script tag');
  assert.ok(!/src=/.test(scripts[0][0]), 'the script is inline');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(html), 'no external stylesheet');
  assert.ok(html.includes('name="viewport"'), 'mobile viewport');
  for (const t of ['div', 'section', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'ul', 'li', 'p', 'h1', 'h2', 'header', 'footer', 'button', 'datalist', 'label', 'noscript']) {
    const open = (html.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (html.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} tags balance`);
  }
  const external = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((u) => /^https?:/.test(u));
  for (const u of external) assert.ok(/venice\.ai|openrouter\.ai|antseedstats\.com|surplusintelligence\.ai/.test(u), `only source links, saw ${u}`);
});

await test('calculatorPageHtml: model input with a datalist, the token fields, the presets, and links to /stats, /llms.txt and /api/prices', () => {
  for (const s of ['id="calc-model"', 'list="calc-model-list"', 'id="calc-model-list"', 'id="calc-in"', 'id="calc-out"', 'id="calc-result"', 'id="calc-anywhere-slot"', '/api/prices', '/stats', '/changes', '/llms.txt', '/calculator?model=', 'unavailable', 'never $0', '0.75 x input + 0.25 x output']) {
    assert.ok(html.includes(s), `page has ${s}`);
  }
  // the presets the task named
  assert.ok(html.includes('Chat agent') && html.includes('2M in / 0.3M out per day'), 'chat agent preset');
  assert.ok(html.includes('Coding agent') && html.includes('20M in / 2M out per day'), 'coding agent preset');
  for (const p of PRESETS) assert.ok(html.includes(`data-preset="${p.id}"`), `preset button ${p.id}`);
  // the page script reads the same-origin /api/prices and carries no hand-typed prices
  assert.ok(html.includes("fetch('/api/prices')"), 'fetches the same-origin /api/prices');
  assert.ok(!/\$5\b|\$25\b|\$4\b|\$20\b/.test(html), 'no hand-typed prices in the page');
  assert.ok(!/NaN|undefined/.test(html), 'no NaN or undefined on the page');
  // every venue the task names is labelled in the client script
  for (const v of VENUES) assert.ok(calcClientScript().includes(VENUE_LABEL[v]), `venue label ${VENUE_LABEL[v]}`);
});

await test('calculatorPageHtml: the client script embeds the same arithmetic functions (no second implementation)', () => {
  const js = calcClientScript();
  assert.ok(js.includes('function venueOffers'), 'venueOffers is embedded');
  assert.ok(js.includes('function cheapestAnywhere'), 'cheapestAnywhere is embedded');
  assert.ok(js.includes('function monthlyBill'), 'monthlyBill is embedded');
  assert.ok(js.includes('function parseCalcParams') && js.includes('function calcParamsString'), 'URL params helpers embedded');
  assert.ok(js.includes('replaceState'), 'the URL is written back on change');
  assert.ok(js.includes("location && location.search"), 'the URL params are read on load');
  // and it is valid JavaScript
  assert.doesNotThrow(() => new Function(js), 'client script parses');
});

// ── Part 3: the client script against a tiny DOM shim and a sample /api/prices payload ──

function makeDom() {
  const els = new Map();
  const mk = (id) => ({
    id, innerHTML: '', textContent: '', className: '', value: '', style: {}, listeners: {},
    addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    querySelectorAll() { return []; },
    querySelector() { return { textContent: '' }; },
    getAttribute() { return null; },
    setAttribute() {},
  });
  // like a real DOM, querySelectorAll returns the SAME nodes every time (so listeners stay attached)
  const presetNodes = PRESETS.map((p) => { const e = mk('preset-' + p.id); e.getAttribute = () => p.id; return e; });
  const doc = {
    getElementById(id) { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); },
    querySelectorAll(sel) {
      if (sel === '[data-preset]') return presetNodes;
      return [];
    },
  };
  return { els, document: doc, get: (id) => { if (!els.has(id)) els.set(id, mk(id)); return els.get(id); } };
}

async function runCalc({ search = '', board = { fetched_at: '2026-12-29T10:00:00.000Z', rows: ROWS }, failFetch = false } = {}) {
  const dom = makeDom();
  const calls = [];
  const historyCalls = [];
  const prev = { document: globalThis.document, fetch: globalThis.fetch, location: globalThis.location, history: globalThis.history };
  globalThis.document = dom.document;
  globalThis.location = { origin: 'https://app-price-board.example', search };
  globalThis.history = { replaceState: (a, b, url) => { historyCalls.push(url); } };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (failFetch) return new Response('down', { status: 503 });
    if (String(url).endsWith('/api/prices')) return new Response(JSON.stringify(board), { status: 200 });
    return new Response(JSON.stringify({ error: 'nope' }), { status: 404 });
  };
  const js = [...calculatorPageHtml().matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  new Function(js)();
  await new Promise((r) => setTimeout(r, 40));
  const restore = () => { globalThis.document = prev.document; globalThis.fetch = prev.fetch; globalThis.location = prev.location; globalThis.history = prev.history; };
  return { dom, calls, historyCalls, get: (id) => dom.get(id), restore };
}

await test('client: loads /api/prices, restores ?model=&in=&out=, sorts cheapest first with % vs priciest', async () => {
  const r = await runCalc({ search: '?model=gemini-4-carbon&in=2&out=0.3' });
  assert.ok(r.calls.includes('/api/prices'), 'fetched the same-origin /api/prices');
  const out = r.get('calc-result').innerHTML;
  // the model list datalist is filled from the payload (priced rows only)
  const dl = r.get('calc-model-list').innerHTML;
  assert.ok(dl.includes('value="gemini-4-carbon"') && dl.includes('value="z-ai-glm-5-3"'), 'datalist filled with the priced models');
  assert.ok(!dl.includes('free-giveaway-model'), 'the free row is not offered');
  // cheapest venue tile, priciest tile, the gap tile
  assert.ok(out.includes('Cheapest venue'), 'cheapest venue tile');
  assert.ok(out.includes('OpenRouter') && out.includes('$420.00'), 'OpenRouter at $420 is the cheapest venue for gemini at chat-agent volume');
  assert.ok(out.includes('Venice') && out.includes('$525.00'), 'Venice at $525');
  assert.ok(out.includes('20.0%'), 'the gap vs priciest is 20.0%');
  assert.ok(out.includes('cheapest'), 'the cheapest row is badged');
  assert.ok(out.includes('spot'), 'the Surplus spot ask is marked');
  // the table is sorted cheapest first: OpenRouter/Surplus spot $420 rows before Venice $525
  const tbody = out.slice(out.indexOf('<tbody>'), out.indexOf('</tbody>'));
  const firstVenice = tbody.indexOf('Venice');
  const firstOpenRouter = tbody.indexOf('OpenRouter');
  assert.ok(firstOpenRouter >= 0 && firstVenice >= 0, 'both venues in the table');
  assert.ok(firstOpenRouter < firstVenice, 'cheapest venue listed first');
  // the priciest row reads 0% vs priciest; the cheapest reads -20.0%
  assert.ok(out.includes('-20.0%'), 'cheapest shows its % below the priciest');
  assert.ok(out.includes('0%'), 'the priciest shows 0%');
  // cheapest model anywhere for the same workload: GLM 5.3 on AntSeed at $17.40
  const aw = r.get('calc-anywhere-slot').innerHTML;
  assert.ok(aw.includes('GLM 5.3') && aw.includes('AntSeed') && aw.includes('$17.40'), 'cheapest model anywhere: GLM 5.3 on AntSeed at $17.40');
  assert.ok(aw.includes('of 4 priced models'), 'names how many models were compared');
  // the shareable link is on the page, with the params
  assert.ok(out.includes('/calculator?model=gemini-4-carbon&amp;in=2&amp;out=0.3') || out.includes('/calculator?model=gemini-4-carbon&in=2&out=0.3'), 'shareable link with the params');
  r.restore();
});

await test('client: a preset fills the tokens and repaints; a model change writes the URL back', async () => {
  const r = await runCalc({ search: '?model=gemini-4-carbon' });
  // no in/out yet: asks for tokens, does not invent a 0 bill
  assert.ok(r.get('calc-result').innerHTML.includes('Enter input and output tokens'), 'asks for tokens when none are given');
  // click the coding-agent preset: 20M in / 2M out -> Venice (5*20 + 25*2) * 30 = 4500
  const preset = r.dom.document.querySelectorAll('[data-preset]').find((b) => b.getAttribute() === 'coding');
  (preset.listeners.click || []).forEach((f) => f({ preventDefault() {} }));
  const out = r.get('calc-result').innerHTML;
  assert.ok(out.includes('$4,500'), 'Venice coding-agent bill $4,500');
  assert.ok(out.includes('$3,600'), 'OpenRouter coding-agent bill $3,600');
  assert.ok(r.historyCalls.some((u) => u.includes('model=gemini-4-carbon') && u.includes('in=20') && u.includes('out=2')), 'URL written back with the preset values');
  // type a different model and in/out, fire input -> repaint + URL
  const sel = r.get('calc-model');
  sel.value = 'z-ai-glm-5-3';
  (sel.listeners.change || []).forEach((f) => f.call(sel));
  const out2 = r.get('calc-result').innerHTML;
  assert.ok(out2.includes('AntSeed') && out2.includes('$156.00'), 'GLM 5.3 coding-agent bill on AntSeed $156');
  assert.ok(r.historyCalls.some((u) => u.includes('model=z-ai-glm-5-3')), 'URL written back for the new model');
  r.restore();
});

await test('client: a partial or missing price shows unavailable, never $0; an unknown model slug is named', async () => {
  const r = await runCalc({ search: '?model=partial-model&in=2&out=0.3' });
  const out = r.get('calc-result').innerHTML;
  assert.ok(out.includes('unavailable'), 'the unavailable venues read unavailable');
  assert.ok(!/\$0\.00/.test(out), 'no fake $0 bill for a missing price');
  assert.ok(out.includes('OpenRouter'), 'the one priced venue is shown');
  r.restore();
  const r2 = await runCalc({ search: '?model=no-such-model&in=2&out=0.3' });
  assert.ok(r2.get('calc-result').innerHTML.includes('No model on the board matches'), 'an unknown slug is named');
  r2.restore();
  const r3 = await runCalc({ failFetch: true });
  assert.ok(r3.get('calc-result').innerHTML.includes('could not be read'), 'a failed /api/prices read says so');
  r3.restore();
});

await test('client: a board with no priced rows says so instead of showing a $0 bill', async () => {
  const r = await runCalc({ search: '?model=x&in=1&out=1', board: { fetched_at: 'x', rows: [] } });
  assert.ok(r.get('calc-result').innerHTML.includes('no priced model'), 'an empty board is explained');
  r.restore();
});

console.log(`\n${passed} calculator tests passed${process.exitCode ? ' (with failures)' : ''}`);
