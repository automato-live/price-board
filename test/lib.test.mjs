// node test/lib.test.mjs — the matching, gap, cheapest and diff logic on sample data.
// No network: fixtures below mirror the real shapes seen on 2026-12-28
// (Venice model_spec.pricing.input.usd, OpenRouter pricing.prompt per token, antseedstats listings).

import assert from 'node:assert/strict';
import {
  normalizeId, compactKey, prefixMatch, parseVenice, parseOpenRouter, parseAntSeed,
  buildRows, cheapestList, makeSnapshot, diffSnapshots, historyFor, findRow, parseDiem, blend,
} from '../worker/lib.js';

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}\n     ${e.message}`);
    process.exitCode = 1;
  }
};

// ── id normalization ──
test('normalizeId strips vendor prefix, lowercases, dots to dashes', () => {
  assert.deepEqual(normalizeId('google/gemini-4-carbon'), { slug: 'gemini-4-carbon', variant: '' });
  assert.deepEqual(normalizeId('Google/Gemini-3.6-Flash'), { slug: 'gemini-3-6-flash', variant: '' });
  assert.deepEqual(normalizeId('anthropic/claude-opus-5.6'), { slug: 'claude-opus-5-6', variant: '' });
  assert.deepEqual(normalizeId('qwen/qwen4-max'), { slug: 'qwen4-max', variant: '' });
  assert.deepEqual(normalizeId('moonshotai/kimi-k3.2-flash'), { slug: 'kimi-k3-2-flash', variant: '' });
  assert.deepEqual(normalizeId('tencent/hy4.1-flash:tee'), { slug: 'hy4-1-flash', variant: 'tee' });
  assert.deepEqual(normalizeId('deepseek-v4-1-flash-1017'), { slug: 'deepseek-v4-1-flash-1017', variant: '' });
  assert.deepEqual(normalizeId('zai-org-glm-5.2'), { slug: 'zai-org-glm-5-2', variant: '' });
  assert.deepEqual(normalizeId('  openai/gpt-4o-mini  '), { slug: 'gpt-4o-mini', variant: '' });
});

test('compactKey ignores dashes and case', () => {
  assert.equal(compactKey('gemini-3-6-flash'), compactKey('gemini-3.6-flash'.replace(/\./g, '-')));
  assert.equal(compactKey('qwen4-max'), compactKey('qwen-4-max'));
  assert.equal(compactKey('claude-opus-5-6'), compactKey('claude-opus-5.6'));
  assert.notEqual(compactKey('gemini-3-5-flash'), compactKey('gemini-3-5-flash-lite'));
});

test('prefixMatch matches vendor-prefixed ids only', () => {
  assert.equal(prefixMatch(compactKey('openai-gpt-6-astra'), compactKey('gpt-6-astra')), true);
  assert.equal(prefixMatch(compactKey('zai-org-glm-5-2'), compactKey('glm-5-2')), true);
  assert.equal(prefixMatch(compactKey('gpt-6-astra'), compactKey('gpt-6-astra-sol')), false, 'longer model is not the same model');
  assert.equal(prefixMatch(compactKey('glm-5-3'), compactKey('glm-5-3-flash')), false);
  assert.equal(prefixMatch(compactKey('gemini-4-neon'), compactKey('gemini-4-neon-pro')), false);
  assert.equal(prefixMatch(compactKey('gpt'), compactKey('openai-gpt')), false, 'too short to prefix match');
  assert.equal(prefixMatch(compactKey('e2ee-glm-5-3-p'), compactKey('glm-5-3')), false, 'e2ee is a separate product');
});

// ── source parsing ──
const VENICE_JSON = {
  data: [
    { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5, diem: 5 }, output: { usd: 25, diem: 25 }, cache_input: { usd: 0.25 } } } },
    { id: 'gemini-3-6-flash', type: 'text', model_spec: { name: 'Gemini 3.6 Flash', pricing: { input: { usd: 0.9375 }, output: { usd: 4.6875 } } } },
    { id: 'z-ai-glm-5-3', type: 'text', model_spec: { name: 'GLM 5.3', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
    { id: 'openai-gpt-6-astra', type: 'text', model_spec: { name: 'GPT-6 Astra', pricing: { input: { usd: 10 }, output: { usd: 50 } } } },
    { id: 'qwen4-max', type: 'text', model_spec: { name: 'Qwen 4 Max', pricing: { input: { usd: 1.875 }, output: { usd: 5.625 } } } },
    { id: 'e2ee-glm-5-3-p', type: 'text', model_spec: { name: 'GLM 5.3 E2EE', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
    { id: 'venice-uncensored-1-2', type: 'text', model_spec: { name: 'Venice Uncensored', pricing: { input: { usd: 0.5 }, output: { usd: 2 } } } },
    // odd shapes the parser must survive
    { id: 'odd-number-pricing', type: 'text', model_spec: { name: 'Odd', pricing: { input: 0.2, output: 0.8 } } },
    { id: 'flat-pricing', type: 'text', pricing: { prompt: '0.3', completion: '1.2' } },
    { id: 'no-price-model', type: 'text', model_spec: { name: 'No price' } },
    { id: 'image-model', type: 'image', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 1 } } } },
    { id: 'text-with-variant:tee', type: 'text', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 2 } } } },
    { type: 'text', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 2 } } } }, // no id: skipped
  ],
};

const OPENROUTER_JSON = {
  data: [
    { id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002', input_cache_read: '0.0000002' } },
    { id: 'google/gemini-3.6-flash', name: 'Google: Gemini 3.6 Flash', pricing: { prompt: '0.00000075', completion: '0.00000375' } },
    { id: 'z-ai/glm-5.3', name: 'Z.AI: GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
    { id: 'openai/gpt-6-astra', name: 'OpenAI: GPT-6 Astra', pricing: { prompt: '0.00001', completion: '0.00005' } },
    { id: 'qwen/qwen4-max', name: 'Qwen: Qwen4 Max', pricing: { prompt: '0.000001425', completion: '0.000004275' } },
    { id: 'z-ai/glm-5.3:free', name: 'Z.AI: GLM 5.3 (free)', pricing: { prompt: '0', completion: '0' } },
    { id: 'openai/gpt-6-astra:tee', name: 'OpenAI: GPT-6 Astra (TEE)', pricing: { prompt: '0.000012', completion: '0.00006' } },
    { id: 'anthropic/claude-opus-5.6', name: 'Anthropic: Claude Opus 5.6', pricing: { prompt: '0.000004', completion: '0.00002' } },
    { id: 'only-on-openrouter/model-x', name: 'Model X', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'bad/prices', name: 'Bad', pricing: { prompt: 'free', completion: null } },
  ],
};

const ANTSEED_LISTINGS = [
  { seller: '0xaaa', seller_name: 'HallPass', model: 'gemini-4-neon', input_usd_per_m: 1.48, output_usd_per_m: 7.4, trusted: true, live: true, health: 'healthy', free: false },
  { seller: '0xbbb', seller_name: 'Venice.ai Proxy', model: 'gemini-4-neon', input_usd_per_m: 2.0625, output_usd_per_m: 10.3125, trusted: true, live: true, health: 'healthy', free: false },
  { seller: '0xccc', seller_name: 'CheapUntrusted', model: 'gemini-4-neon', input_usd_per_m: 0.01, output_usd_per_m: 0.02, trusted: false, live: true },
  { seller: '0xddd', seller_name: 'FreeSeller', model: 'gemini-4-neon', input_usd_per_m: 0, output_usd_per_m: 0, trusted: true, live: true, free: true },
  { seller: '0xeee', seller_name: 'DeadSeller', model: 'gemini-4-neon', input_usd_per_m: 0.01, output_usd_per_m: 0.01, trusted: true, live: false },
  { seller: '0xaaa', seller_name: 'HallPass', model: 'openai-gpt-6-astra', input_usd_per_m: 0.04, output_usd_per_m: 0.2, trusted: true, live: true },
  { seller: '0xaaa', seller_name: 'HallPass', model: 'kimi-k3', input_usd_per_m: 0.69, output_usd_per_m: 5.5, trusted: true, live: true },
  { seller: '0xaaa', seller_name: 'HallPass', model: 'pixverse-c1-image-to-video', input_usd_per_m: null, output_usd_per_m: null, trusted: true, live: true, capabilities: ['Image/Video'] },
  { seller: '0xaaa', seller_name: 'HallPass', model: 'z-ai-glm-5-3', input_usd_per_m: 0.2, output_usd_per_m: 0.6, trusted: true, live: true },
];

test('parseVenice reads model_spec.pricing.input.usd and survives odd shapes', () => {
  const v = parseVenice(VENICE_JSON);
  const byId = Object.fromEntries(v.map((m) => [m.id, m]));
  assert.equal(byId['gemini-4-carbon'].input, 5);
  assert.equal(byId['gemini-4-carbon'].output, 25);
  assert.equal(byId['gemini-4-carbon'].cache, 0.25);
  assert.equal(byId['gemini-4-carbon'].slug, 'gemini-4-carbon');
  assert.equal(byId['gemini-3-6-flash'].slug, 'gemini-3-6-flash');
  assert.equal(byId['odd-number-pricing'].input, 0.2, 'numeric pricing accepted');
  assert.equal(byId['flat-pricing'].input, 0.3, 'string pricing accepted');
  assert.equal(byId['flat-pricing'].output, 1.2);
  assert.equal(byId['no-price-model'], undefined, 'no price: dropped');
  assert.equal(byId['image-model'], undefined, 'non-text: dropped');
  assert.equal(byId['text-with-variant:tee'], undefined, 'variant ids are not rows');
  assert.equal(v.length, 9, '9 priced text models (image, no-price, variant and id-less dropped)');
  assert.equal(byId['e2ee-glm-5-3-p'].slug, 'e2ee-glm-5-3-p', 'e2ee kept as its own row');
});

test('parseOpenRouter scales per-token prices by 1e6 and flags variants', () => {
  const o = parseOpenRouter(OPENROUTER_JSON);
  const byId = Object.fromEntries(o.map((m) => [m.id, m]));
  assert.ok(Math.abs(byId['google/gemini-4-carbon'].input - 4) < 1e-9);
  assert.ok(Math.abs(byId['google/gemini-4-carbon'].output - 20) < 1e-9);
  assert.ok(Math.abs(byId['google/gemini-4-carbon'].cache - 0.2) < 1e-9);
  assert.equal(byId['google/gemini-4-carbon'].slug, 'gemini-4-carbon');
  assert.equal(byId['google/gemini-4-carbon'].variant, '');
  assert.equal(byId['z-ai/glm-5.3:free'].variant, 'free');
  assert.equal(byId['z-ai/glm-5.3:free'].slug, 'glm-5-3');
  assert.ok(Math.abs(byId['qwen/qwen4-max'].input - 1.425) < 1e-9);
  assert.equal(byId['bad/prices'], undefined, 'unparseable prices dropped');
});

test('parseAntSeed keeps trusted live listings, cheapest per model, skips unpriced', () => {
  const m = parseAntSeed(ANTSEED_LISTINGS);
  const neon = m.get(compactKey('gemini-4-neon'));
  assert.ok(neon, 'gemini-4-neon present');
  assert.equal(neon.listings, 3, 'untrusted and dead listings excluded');
  assert.equal(neon.sellers, 3);
  assert.equal(neon.seller, 'FreeSeller', 'free trusted listing is cheapest');
  assert.equal(neon.free, true);
  assert.equal(neon.input, 0);
  const astra = m.get(compactKey('openai-gpt-6-astra'));
  assert.equal(astra.input, 0.04);
  assert.equal(m.get(compactKey('pixverse-c1-image-to-video')), undefined, 'no token price: skipped');
  assert.ok(m.get(compactKey('z-ai-glm-5-3')), 'z-ai-glm-5-3 kept under its own compact key');
  assert.equal(m.size, 4);
});

// ── matching + gaps ──
const venice = parseVenice(VENICE_JSON);
const openrouter = parseOpenRouter(OPENROUTER_JSON);
const antseed = parseAntSeed(ANTSEED_LISTINGS);
const rows = buildRows(venice, openrouter, antseed);
const row = (slug) => rows.find((r) => r.slug === slug);

test('buildRows joins on normalized slug and vendor-prefix ids', () => {
  const carbon = row('gemini-4-carbon');
  assert.equal(carbon.openrouter.id, 'google/gemini-4-carbon');
  assert.equal(carbon.venice.input, 5);
  assert.equal(carbon.openrouter.input, 4);
  assert.equal(carbon.matched, true);

  const astra = row('openai-gpt-6-astra');
  assert.equal(astra.openrouter.id, 'openai/gpt-6-astra', 'exact compact key beats the :tee variant');
  assert.equal(astra.openrouter.input, 10);
  assert.equal(astra.antseed.input, 0.04, 'antseed vendor-prefixed id matched');

  const glm = row('z-ai-glm-5-3');
  assert.equal(glm.openrouter.id, 'z-ai/glm-5.3', 'base listing picked over :free');
  assert.equal(glm.openrouter.input, 1.75);
  assert.equal(glm.antseed.input, 0.2);

  const qwen = row('qwen4-max');
  assert.equal(qwen.openrouter.id, 'qwen/qwen4-max');
  assert.ok(Math.abs(qwen.openrouter.input - 1.425) < 1e-9);

  assert.equal(row('venice-uncensored-1-2').matched, false, 'unmatched venice model kept as a row');
  assert.equal(row('venice-uncensored-1-2').openrouter, null);
  assert.equal(row('venice-uncensored-1-2').cheapest.source, 'venice');
  assert.equal(row('e2ee-glm-5-3-p').openrouter, null, 'e2ee model does not borrow the plain listing');
  assert.equal(rows.some((r) => r.slug === 'model-x'), false, 'OpenRouter-only models are not rows');
  assert.equal(rows.length, 9);
});

test('gap and vs_openrouter are computed on the blend', () => {
  const carbon = row('gemini-4-carbon');
  // venice blend 0.75*5 + 0.25*25 = 10 ; openrouter 0.75*4 + 0.25*20 = 8
  assert.equal(carbon.venice.blend, 10);
  assert.equal(carbon.openrouter.blend, 8);
  assert.equal(carbon.cheapest.source, 'openrouter');
  assert.equal(carbon.priciest.source, 'venice');
  assert.equal(carbon.gap_pct, 20); // (10-8)/10
  assert.equal(carbon.vs_openrouter.cheaper, 'openrouter');
  assert.equal(carbon.vs_openrouter.gap_pct, 20);

  const glm = row('z-ai-glm-5-3');
  assert.equal(glm.cheapest.source, 'antseed');
  // antseed blend 0.75*0.2+0.25*0.6 = 0.3 ; venice 0.75*1.75+0.25*5.5 = 2.6875
  assert.equal(glm.cheapest.blend, 0.3);
  assert.equal(glm.gap_pct, 88.8); // (2.6875-0.3)/2.6875 = 88.84%
  assert.equal(glm.vs_openrouter.cheaper, 'venice', 'venice 2.6875 vs openrouter 2.6875 -> venice ties, chosen');
  assert.equal(glm.vs_openrouter.gap_pct, 0);

  const astra = row('openai-gpt-6-astra');
  assert.equal(astra.cheapest.source, 'antseed');
  assert.equal(astra.gap_pct, 99.6); // venice blend 20 vs antseed 0.08 -> 99.6%
});

test('blend weights are stated and consistent', () => {
  assert.equal(blend(5, 25), 10);
  assert.equal(blend(4, 20), 8);
  assert.equal(blend(null, 2), 2, 'one-sided price uses that side for both');
  assert.equal(blend(null, null), null);
});

test('cheapestList ranks matched models by cheapest blend, skips unmatched', () => {
  const list = cheapestList(rows, 20);
  assert.equal(list[0].slug, 'openai-gpt-6-astra');
  assert.equal(list[0].source, 'antseed');
  assert.equal(list[0].antseed.seller, 'HallPass');
  assert.equal(list.length, 5, 'matched rows only: 9 rows minus 4 unmatched');
  for (let i = 1; i < list.length; i++) assert.ok(list[i].blend >= list[i - 1].blend, 'sorted ascending');
  assert.equal(cheapestList(rows, 2).length, 2);
});

// ── snapshots and diffs ──
const board = {
  fetched_at: '2026-12-28T05:00:00.000Z',
  rows,
  diem: { supply: 37716.5, staked: 29613.2, share_pct: 78.52 },
  antseed: { ok: true, sellers: 108, settled_24h_usd: '12323.80', models_matched: 3 },
  counts: { venice_text_priced: 7, matched_any: 6 },
};
const snap28 = makeSnapshot(board, '2026-12-28');

test('makeSnapshot stores compact rows and counts', () => {
  assert.equal(snap28.day, '2026-12-28');
  assert.equal(snap28.rows.length, 9);
  const carbon = snap28.rows.find((r) => r.s === 'gemini-4-carbon');
  assert.deepEqual(carbon.v, [5, 25]);
  assert.deepEqual(carbon.o, [4, 20]);
  assert.equal(carbon.a, null);
  assert.equal(snap28.diem.staked, 29613.2);
  assert.equal(snap28.antseed.sellers, 108);
});

test('diffSnapshots: first day has no prices, only a note and the matched list', () => {
  const d = diffSnapshots(null, snap28);
  assert.deepEqual(d.prices, []);
  assert.equal(d.diem, null);
  assert.ok(d.added.includes('gemini-4-carbon'));
  assert.equal(d.note, 'no earlier snapshot stored yet');
});

test('diffSnapshots finds price moves, additions, removals and DIEM deltas', () => {
  const prev = JSON.parse(JSON.stringify(snap28));
  prev.day = '2026-12-27';
  // yesterday: venice carbon was 4.5 in; openrouter carbon 4 in (no change); antseed glm was 0.25 in; diem lower
  prev.rows.find((r) => r.s === 'gemini-4-carbon').v = [4.5, 25];
  prev.rows.find((r) => r.s === 'z-ai-glm-5-3').a = [0.25, 0.6];
  prev.rows.find((r) => r.s === 'qwen4-max').o = null; // openrouter listing appeared today
  prev.rows.push({ k: compactKey('old-model'), s: 'old-model', v: [1, 2], o: [1, 2], a: null }); // dropped today
  prev.diem = { supply: 37694.5, staked: 29594.1, share_pct: 78.51 };
  prev.antseed = { sellers: 100, settled_24h_usd: '11000.00', models: 2 };

  const cur = JSON.parse(JSON.stringify(snap28));
  cur.rows.find((r) => r.s === 'openai-gpt-6-astra').a = [0.02, 0.1]; // antseed price cut
  cur.diem = { supply: 37716.5, staked: 29613.2, share_pct: 78.52 };
  cur.antseed = { sellers: 108, settled_24h_usd: '12323.80', models: 3 };

  const d = diffSnapshots(prev, cur);
  const find = (slug, source, field) => d.prices.find((p) => p.slug === slug && p.source === source && p.field === field);

  const vc = find('gemini-4-carbon', 'venice', 'input');
  assert.ok(vc, 'venice carbon input move reported');
  assert.equal(vc.from, 4.5);
  assert.equal(vc.to, 5);
  assert.equal(vc.dir, 'up');
  assert.equal(vc.pct, 11.1);

  const ag = find('z-ai-glm-5-3', 'antseed', 'input');
  assert.ok(ag, 'antseed glm input move reported');
  assert.equal(ag.from, 0.25);
  assert.equal(ag.to, 0.2);
  assert.equal(ag.dir, 'down');
  assert.equal(ag.pct, -20);

  const aa = find('openai-gpt-6-astra', 'antseed', 'input');
  assert.ok(aa, 'antseed astra cut reported');
  assert.equal(aa.from, 0.04);
  assert.equal(aa.to, 0.02);
  assert.equal(aa.pct, -50);

  assert.ok(find('openai-gpt-6-4-astra') === undefined);
  assert.equal(find('openai-gpt-6-astra', 'antseed', 'output').from, 0.2, 'the output cut is reported too');
  assert.equal(d.prices.length, 4, 'unchanged prices are not reported: 3 models moved, astra on both sides');
  assert.ok(d.added.includes('qwen4-max (openrouter)'), 'new openrouter listing reported as added');
  assert.ok(d.removed.includes('old-model'), 'dropped matched model reported as removed');
  assert.equal(d.diem.supply_delta, 22);
  assert.equal(d.diem.staked_delta, 19.1);
  assert.equal(d.antseed.sellers_delta, 8);
  assert.equal(d.against_day, '2026-12-27');
  // sorted by absolute % move
  assert.equal(d.prices[0].slug, 'openai-gpt-6-astra');
});

test('diffSnapshots handles a null cur and a null diem safely', () => {
  const d = diffSnapshots(snap28, null);
  assert.deepEqual(d.prices, []);
  const a = JSON.parse(JSON.stringify(snap28));
  a.diem = null;
  const b = JSON.parse(JSON.stringify(snap28));
  b.day = '2026-12-29';
  const d2 = diffSnapshots(a, b);
  assert.equal(d2.diem, null, 'missing diem on one side gives null, not 0');
});

test('historyFor returns one point per stored day, oldest first', () => {
  const d27 = JSON.parse(JSON.stringify(snap28));
  d27.day = '2026-12-27';
  d27.rows.find((r) => r.s === 'gemini-4-carbon').v = [4.5, 25];
  const d29 = JSON.parse(JSON.stringify(snap28));
  d29.day = '2026-12-29';
  d29.rows.find((r) => r.s === 'gemini-4-carbon').v = [6, 30];
  const h = historyFor([d29, d27, snap28], 'gemini-4-carbon');
  assert.equal(h.slug, 'gemini-4-carbon');
  assert.deepEqual(h.days.map((x) => x.day), ['2026-12-27', '2026-12-28', '2026-12-29']);
  assert.equal(h.days[0].venice.input, 4.5);
  assert.equal(h.days[2].venice.output, 30);
  assert.equal(h.days[1].openrouter.blend, 8);
  const h2 = historyFor([d27, snap28], 'google/gemini-4-carbon');
  assert.equal(h2.days.length, 2, 'openrouter id resolves to the same series');
  const h3 = historyFor([d27, snap28], 'not-a-model');
  assert.deepEqual(h3.days, [], 'unknown slug: empty history, no throw');
});

test('findRow resolves loose queries', () => {
  assert.equal(findRow(rows, 'gemini-4-carbon').slug, 'gemini-4-carbon');
  assert.equal(findRow(rows, 'google/gemini-4-carbon').slug, 'gemini-4-carbon');
  assert.equal(findRow(rows, 'Gemini-4-Carbon').slug, 'gemini-4-carbon');
  assert.equal(findRow(rows, 'openai-gpt-6-astra').slug, 'openai-gpt-6-astra');
  assert.equal(findRow(rows, 'openai/gpt-6-astra').slug, 'openai-gpt-6-astra');
  assert.equal(findRow(rows, 'nope'), null);
  assert.equal(findRow(rows, ''), null);
});

test('parseDiem: bad reads are null, never zero', () => {
  const supply = '0x' + (37694506118353310000000n).toString(16);
  const staked = '0x' + (29594085251077697000000n).toString(16);
  const d = parseDiem(supply, staked);
  assert.ok(Math.abs(d.supply - 37694.51) < 0.01, String(d.supply));
  assert.ok(Math.abs(d.staked - 29594.09) < 0.01, String(d.staked));
  assert.ok(Math.abs(d.share_pct - 78.51) < 0.02);
  assert.equal(parseDiem(null, staked), null);
  assert.equal(parseDiem(supply, '0x'), null);
  assert.equal(parseDiem('0x0', staked), null, 'zero supply is a failed read, not a real zero');
  assert.equal(parseDiem('nonsense', staked), null);
  assert.equal(parseDiem(supply, undefined), null);
});

console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures)' : ''}`);
