// node test/lib.test.mjs — the matching, gap, cheapest and diff logic on sample data.
// No network: fixtures below mirror the real shapes seen on 2026-12-28
// (Venice model_spec.pricing.input.usd, OpenRouter pricing.prompt per token, antseedstats listings).

import assert from 'node:assert/strict';
import {
  normalizeId, compactKey, prefixMatch, parseVenice, parseOpenRouter, parseAntSeed,
  parseSurplusPrices, parseSurplusMarkets, parseDeepInfra, freeRows, paidRows, diemWithFallback,
  buildRows, cheapestList, postedOffers, postedCheapest, postedCheapestList, antseedOffer, spotAsk, makeSnapshot, diffSnapshots, historyFor, findRow, parseDiem, blend,
  modelPageHtml, atomFeed, llmsTxt, annotateRowFreshness, ageSeconds, formatAge, staleAgeLabel, round, surplusLowestAsk, surplusSpotEntry,
  modelPriceSummary,
  lastChangedFor, annotateLastChanged, unchangedSinceLabel, LAST_CHANGED_RULE, LAST_CHANGED_NOTE,
  deepinfraCacheUsd,
} from '../worker/lib.js';
import { lastChangedBlock } from '../worker/stats.js';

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

// v23: DeepInfra's public model list — the real shape (a JSON array, prices in CENTS per token):
// one valid row, a private:1 row, an embeddings row, a row with a null output price, a deprecated
// row with replaced_by, a non-token (image) pricing row and one model the other venues list too.
const DEEPINFRA_JSON = [
  { model_name: 'Qwen/Qwen3-Coder-30B-A3B-Instruct', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 7e-6, cents_per_output_token: 0.000026, rate_per_input_token_cached: null }, max_tokens: 262144, private: 0 },
  { model_name: 'meta-llama/Llama-4-Secret-Private', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.0001, cents_per_output_token: 0.0002, rate_per_input_token_cached: null }, max_tokens: 8192, private: 1 },
  { model_name: 'BAAI/bge-base-en-v1.5', type: 'embeddings', tags: ['embeddings'], pricing: { type: 'tokens', cents_per_input_token: 0.00005, cents_per_output_token: 0 }, max_tokens: 512, private: 0 },
  { model_name: 'Qwen/Qwen3-Null-Out', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.0000834, cents_per_output_token: null, rate_per_input_token_cached: null }, max_tokens: 32768, private: 0 },
  { model_name: 'Qwen/Qwen2.5-7B-Instruct', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.00005, cents_per_output_token: 0.0001, rate_per_input_token_cached: 0.2 }, max_tokens: 32768, private: 0, deprecated: 1763168602, replaced_by: 'Qwen/Qwen3-30B-A3B' },
  { model_name: 'black-forest-labs/FLUX-1-schnell', type: 'image-generation', tags: ['image'], pricing: { type: 'image', cents_per_input_token: 0.01, cents_per_output_token: 0 }, private: 0 },
  { model_name: 'google/gemini-4-carbon', type: 'text-generation', tags: ['openai'], pricing: { type: 'tokens', cents_per_input_token: 0.0004, cents_per_output_token: 0.002, rate_per_input_token_cached: null }, max_tokens: 1000000, private: 0 },
];

test('parseDeepInfra: cents per token x 10000 -> USD per 1M; keeps public text-generation token rows only', () => {
  const d = parseDeepInfra(DEEPINFRA_JSON);
  assert.equal(d.length, 3, '3 of 7 rows kept: the valid row, the deprecated/replaced row and the shared gemini row');
  const byId = Object.fromEntries(d.map((m) => [m.id, m]));
  const q = byId['Qwen/Qwen3-Coder-30B-A3B-Instruct'];
  assert.ok(q, 'the valid text-generation row is kept');
  assert.equal(q.input, 0.07, '7e-6 cents/token = $0.07 per 1M');
  assert.equal(q.output, 0.26, '0.000026 cents/token = $0.26 per 1M');
  assert.equal(q.cache, null, 'a null cached rate stays null, never 0');
  assert.equal(q.slug, 'qwen3-coder-30b-a3b-instruct', 'vendor prefix stripped, same slug as the other venues');
  assert.equal(q.key, compactKey('qwen3-coder-30b-a3b-instruct'));
  assert.equal(q.name, 'Qwen/Qwen3-Coder-30B-A3B-Instruct');
  assert.equal(q.context, 262144);
  assert.equal(q.variant, '');
  // a deprecated row that still lists a public token price is kept (replaced_by is not a reason to drop a listed price)
  const old = byId['Qwen/Qwen2.5-7B-Instruct'];
  assert.ok(old, 'deprecated/replaced row kept: it is still publicly priced');
  assert.equal(old.slug, 'qwen2-5-7b-instruct', 'dots to dashes like every other id');
  assert.equal(old.input, 0.5, '0.00005 cents/token = $0.5 per 1M');
  assert.equal(old.output, 1, '0.0001 cents/token = $1 per 1M');
  // rate_per_input_token_cached is a RATE MULTIPLIER on the input price (0.2 = 20% of input),
  // NOT cents per token: 0.5 x 0.2 = $0.1 per 1M (the old buggy code would have said 0.2 x 10000 = 2000)
  assert.equal(old.cache, 0.1, 'rate 0.2 on a $0.5 input = $0.1 per 1M cached (20% of input)');
  assert.equal(byId['meta-llama/Llama-4-Secret-Private'], undefined, 'private:1 is not in the public price list');
  assert.equal(byId['BAAI/bge-base-en-v1.5'], undefined, 'an embeddings row is not a text-generation row');
  assert.equal(byId['Qwen/Qwen3-Null-Out'], undefined, 'a null cents_per_output_token is skipped, never 0');
  assert.equal(byId['black-forest-labs/FLUX-1-schnell'], undefined, 'non-token pricing (type image) is skipped');
  assert.equal(parseDeepInfra([]).length, 0, 'an empty list parses to no rows (never a row of 0)');
  assert.equal(parseDeepInfra(null).length, 0, 'a null body parses to no rows');
  assert.equal(parseDeepInfra({ data: DEEPINFRA_JSON }).length, 3, 'a {data:[...]} wrapper is accepted too');
  // zero input is allowed when the output price is above 0; a zero or negative output is not a price
  const edge = parseDeepInfra([
    { model_name: 'x/zero-in', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0, cents_per_output_token: 0.0001 }, private: 0 },
    { model_name: 'x/zero-out', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.0001, cents_per_output_token: 0 }, private: 0 },
    { model_name: 'x/string-cents', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: '0.0000834', cents_per_output_token: '0.0002' }, private: 0 },
    { model_name: 'x/no-pricing-type', type: 'text-generation', pricing: { cents_per_input_token: 0.0001, cents_per_output_token: 0.0002 }, private: 0 },
    { model_name: 'x/private-flag-missing', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.0001, cents_per_output_token: 0.0002 } },
  ]);
  const e = Object.fromEntries(edge.map((m) => [m.id, m]));
  assert.ok(e['x/zero-in'], '0 input with a positive output is kept');
  assert.equal(e['x/zero-in'].input, 0);
  assert.equal(e['x/zero-out'], undefined, 'a 0 output price is skipped');
  assert.ok(e['x/string-cents'], 'string cents are read as numbers');
  assert.equal(e['x/string-cents'].input, 0.834, '0.0000834 cents/token = $0.834 per 1M');
  assert.equal(e['x/no-pricing-type'], undefined, 'pricing.type must be "tokens"');
  assert.equal(e['x/private-flag-missing'], undefined, 'private must be 0');
});

// v23 fix: rate_per_input_token_cached is a RATE MULTIPLIER on the input price (0.2 = 20% of input),
// NOT cents per token. The old code did rate x 10000 and published "cache": 5000 for a 0.2 rate
// (seen live on deepseek-v3-2 and google-gemma-4-31b-it). cached USD per 1M = cents x 10000 x rate.
test('parseDeepInfra cached input price: rate_per_input_token_cached is a multiplier, never cents per token', () => {
  // the exact live case: deepseek-v3-2, input $0.26/1M (0.000026 cents/token), rate 0.2 -> $0.052/1M
  const live = parseDeepInfra([
    { model_name: 'deepseek-ai/DeepSeek-V3.2', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.00042, rate_per_input_token_cached: 0.2 }, private: 0 },
    // GLM-4.6 from the live list: 0.00005 cents/token = $0.50/1M, rate 0.2 -> $0.10/1M cached
    { model_name: 'zai-org/GLM-4.6', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.00005, cents_per_output_token: 0.0002, rate_per_input_token_cached: 0.2 }, private: 0 },
    // google-gemma-4-31b-it was the other row that showed 5000 live
    { model_name: 'google/gemma-4-31b-it', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000004, cents_per_output_token: 0.000008, rate_per_input_token_cached: 0.25 }, private: 0 },
  ]);
  const byId = Object.fromEntries(live.map((m) => [m.id, m]));
  const ds = byId['deepseek-ai/DeepSeek-V3.2'];
  assert.equal(ds.input, 0.26, 'input 0.000026 cents/token = $0.26 per 1M');
  assert.equal(ds.cache, 0.052, 'rate 0.2 on a $0.26 input = $0.052 per 1M cached (20% of input), not 5000');
  assert.ok(ds.cache < ds.input, 'a cached token never costs more than a fresh one');
  const glm = byId['zai-org/GLM-4.6'];
  assert.equal(glm.input, 0.5);
  assert.equal(glm.cache, 0.1, 'GLM-4.6: $0.50 x 0.2 = $0.10 per 1M cached');
  const gemma = byId['google/gemma-4-31b-it'];
  assert.equal(gemma.input, 0.04);
  assert.equal(gemma.cache, 0.01, 'gemma-4-31b-it: $0.04 x 0.25 = $0.01 per 1M cached, not 2500');
  // a null, 0, negative or non-finite rate is "no cached price listed": null, never 0 and never 5000
  const edge = parseDeepInfra([
    { model_name: 'x/null-rate', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001, rate_per_input_token_cached: null }, private: 0 },
    { model_name: 'x/no-rate-field', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001 }, private: 0 },
    { model_name: 'x/zero-rate', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001, rate_per_input_token_cached: 0 }, private: 0 },
    { model_name: 'x/neg-rate', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001, rate_per_input_token_cached: -0.2 }, private: 0 },
    { model_name: 'x/string-rate', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001, rate_per_input_token_cached: '0.2' }, private: 0 },
    { model_name: 'x/junk-rate', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001, rate_per_input_token_cached: 'n/a' }, private: 0 },
    // an absurd rate above 1 (or a raw value misread as a rate) is not a cached price: null, never a price above input
    { model_name: 'x/rate-above-1', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.0001, rate_per_input_token_cached: 2 }, private: 0 },
    // a $0 input has no cached price to state (never 0)
    { model_name: 'x/zero-input-rate', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0, cents_per_output_token: 0.0001, rate_per_input_token_cached: 0.2 }, private: 0 },
  ]);
  const e = Object.fromEntries(edge.map((m) => [m.id, m]));
  assert.equal(e['x/null-rate'].cache, null, 'a null rate stays null, never 0');
  assert.equal(e['x/no-rate-field'].cache, null, 'a missing rate stays null');
  assert.equal(e['x/zero-rate'].cache, null, 'a 0 rate is not a price: null');
  assert.equal(e['x/neg-rate'].cache, null, 'a negative rate is not a price: null');
  assert.equal(e['x/string-rate'].cache, 0.052, 'a numeric string rate is read as a number');
  assert.equal(e['x/junk-rate'].cache, null, 'a non-numeric rate is null, never NaN');
  assert.equal(e['x/rate-above-1'].cache, null, 'a rate above 1 is absurd: null, never a price above input');
  assert.equal(e['x/rate-above-1'].input, 0.26, 'the input price itself is still read');
  assert.equal(e['x/zero-input-rate'].cache, null, 'a $0 input has no cached price: null, never 0');
  // deepinfraCacheUsd directly: the conversion helper
  assert.equal(deepinfraCacheUsd(0.000026, 0.2), 0.052);
  assert.equal(deepinfraCacheUsd(0.000026, null), null);
  assert.equal(deepinfraCacheUsd(0.000026, 0), null);
  assert.equal(deepinfraCacheUsd(0.000026, 10000), null, 'an absurd rate is null, never a cache price above input');
  assert.equal(deepinfraCacheUsd(0.000026, 1), 0.26, 'a rate of exactly 1 means cached = input (the boundary is kept)');
  assert.equal(deepinfraCacheUsd(0.000026, 1.01), null, 'a rate just above 1 is null');
  assert.equal(deepinfraCacheUsd(0, 0.2), null);
  assert.equal(deepinfraCacheUsd(null, 0.2), null);
  // no DeepInfra cache price can ever be absurdly large in the board rows either
  const rows = buildRows(parseVenice({ data: [{ id: 'deepseek-v3-2', type: 'text', model_spec: { name: 'DeepSeek V3.2', pricing: { input: { usd: 0.26 }, output: { usd: 4.2 } } } }] }), [], new Map(), null,
    parseDeepInfra([{ model_name: 'deepseek-ai/DeepSeek-V3.2', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000026, cents_per_output_token: 0.00042, rate_per_input_token_cached: 0.2 }, private: 0 }]));
  const r = rows.find((x) => x.slug === 'deepseek-v3-2');
  assert.equal(r.deepinfra.cache, 0.052, 'the board row carries the corrected DeepInfra cached price');
  assert.ok(r.deepinfra.cache <= r.deepinfra.input, 'row cache is never above row input');
});

test('parseAntSeed keeps trusted live listings, cheapest PAID offer per model, free kept apart', () => {
  const m = parseAntSeed(ANTSEED_LISTINGS);
  const neon = m.get(compactKey('gemini-4-neon'));
  assert.ok(neon, 'gemini-4-neon present');
  assert.equal(neon.listings, 3, 'untrusted and dead listings excluded');
  assert.equal(neon.sellers, 3);
  assert.equal(neon.seller, 'HallPass', 'the free listing does not win the paid cheapest offer');
  assert.equal(neon.input, 1.48, 'paid cheapest: HallPass 1.48, not FreeSeller 0');
  assert.equal(neon.free, true, 'a free seller also lists it');
  assert.equal(neon.free_listings, 1);
  assert.equal(neon.free_seller, 'FreeSeller');
  assert.equal(neon.paid, true);
  const astra = m.get(compactKey('openai-gpt-6-astra'));
  assert.equal(astra.input, 0.04);
  assert.equal(m.get(compactKey('pixverse-c1-image-to-video')), undefined, 'no token price: skipped');
  assert.ok(m.get(compactKey('z-ai-glm-5-3')), 'z-ai-glm-5-3 kept under its own compact key');
  assert.equal(m.size, 4);
  // a model listed ONLY by a free seller is a free offer, not a priced one
  const only = parseAntSeed([{ seller: '0xfff', seller_name: 'FreeOnly', model: 'free-model', input_usd_per_m: 0, output_usd_per_m: 0, trusted: true, live: true, free: true }]);
  const f = only.get(compactKey('free-model'));
  assert.equal(f.paid, false);
  assert.equal(f.free, true);
  assert.equal(f.input, 0);
});

// ── Surplus Intelligence ──
const SURPLUS_PRICES = {
  models: [
    {
      model: 'claude-fable-5.2', displayName: 'Anthropic: Claude Fable 5.2', modelProvider: 'Anthropic',
      providers: [
        { provider: 'openrouter', providerName: 'OpenRouter', providerModelId: 'anthropic/claude-fable-5.2', pricing: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 } },
        { provider: 'venice', providerName: 'Venice AI', providerModelId: 'claude-fable-5-2', pricing: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 } },
        { provider: 'anthropic', providerName: 'Anthropic', providerModelId: 'claude-fable-5-2', pricing: { input: 9, output: 45, cacheRead: 0.9 } },
      ],
    },
    {
      model: 'openai-gpt-oss-120b', displayName: 'OpenAI: GPT-OSS 120B', modelProvider: 'OpenAI',
      providers: [
        { provider: 'venice', providerName: 'Venice AI', providerModelId: 'openai-gpt-oss-120b', pricing: { input: 0.1, output: 0.5 } },
      ],
    },
    { model: 'no-prices-model', displayName: 'No prices', modelProvider: 'X', providers: [{ provider: 'venice', pricing: { input: null, output: null } }] },
    { model: 'google/gemini-4-carbon', displayName: 'Google: Gemini 4 Carbon', modelProvider: 'Google', providers: [{ provider: 'venice', providerName: 'Venice AI', providerModelId: 'gemini-4-carbon', pricing: { input: 5, output: 25 } }] },
  ],
};
const SURPLUS_MARKETS = {
  markets: [
    // v18: the real /api/markets shape — num_sellers, seller_count and healthy_seller_count are
    // three different counts, and healthy_seller_count can be HIGHER than num_sellers (it is
    // counted per provider). Soren saw 43 / 47 on claude-opus-5.6.
    { model: 'openai-gpt-oss-120b', best_trusted_input_per_1m: 70000, best_trusted_output_per_1m: 300000, best_input_per_1m: 70000, best_output_per_1m: 300000, direct_input_per_1m: 700000, direct_output_per_1m: 3000000, best_live_discount_pct: 99.9, median_live_discount_pct: 85, num_sellers: 98, seller_count: 120, healthy_seller_count: 337, total_cap: 0, discounted_liquidity_usd: 21133990124, discounted_liquidity_offer_count: 34, uncapped_discounted_offer_count: 157 },
    { model: 'claude-fable-5.2', best_trusted_input_per_1m: 4000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: null, median_live_discount_pct: null, num_sellers: 12, healthy_seller_count: 9, total_cap: 5000000, discounted_liquidity_usd: 0, discounted_liquidity_offer_count: 0, uncapped_discounted_offer_count: 3 },
    { model: 'nothing-on-sale', best_trusted_input_per_1m: null, best_trusted_output_per_1m: null, best_input_per_1m: null, best_output_per_1m: null, num_sellers: 0 },
    // claude-opus-5.6 as Soren reported it (#4742): trusted ask $2.88/$14.40, a lower open best ask
    // $0.99321/$4.96605 that `cheapest` never compared, 43 sellers on the model, healthy count 47
    { model: 'claude-opus-5.6', best_trusted_input_per_1m: 2880000, best_trusted_output_per_1m: 14400000, best_input_per_1m: 993210, best_output_per_1m: 4966050, direct_input_per_1m: 4000000, direct_output_per_1m: 20000000, best_live_discount_pct: 50.5, median_live_discount_pct: 24, num_sellers: 43, seller_count: 47, healthy_seller_count: 47, total_cap: 0, discounted_liquidity_usd: 0, discounted_liquidity_offer_count: 0, uncapped_discounted_offer_count: 47 },
  ],
};

test('parseSurplusPrices reads the reference matrix: venice = reference, lowest = cheapest provider', () => {
  const sp = parseSurplusPrices(SURPLUS_PRICES);
  assert.equal(sp.length, 3, 'a model with no price anywhere is dropped');
  const fable = sp.find((m) => m.id === 'claude-fable-5.2');
  assert.equal(fable.slug, 'claude-fable-5-2');
  assert.equal(fable.reference.provider, 'venice');
  assert.equal(fable.reference.input, 8);
  assert.equal(fable.reference.output, 40);
  assert.equal(fable.lowest.provider, 'openrouter', 'cheapest provider listed is openrouter 8/40 (ties venice, first seen)');
  assert.equal(fable.lowest.input, 8);
  assert.equal(fable.providers.length, 3);
  assert.ok(fable.altKey, 'display name is an extra match key');
  const oss = sp.find((m) => m.id === 'openai-gpt-oss-120b');
  assert.equal(oss.reference.input, 0.1);
  assert.equal(oss.lowest.provider, 'venice');
  const carbon = sp.find((m) => m.slug === 'gemini-4-carbon');
  assert.equal(carbon.reference.input, 5, 'vendor prefix stripped from the surplus id');
});

test('parseSurplusMarkets converts micro-dollars per 1M to USD per 1M and keeps nulls null', () => {
  const mk = parseSurplusMarkets(SURPLUS_MARKETS);
  assert.equal(mk.length, 4, 'a market with no ask is still listed (its ask blend is null)');
  const oss = mk.find((m) => m.id === 'openai-gpt-oss-120b');
  assert.equal(oss.ask.input, 0.07);
  assert.equal(oss.ask.output, 0.3);
  assert.equal(oss.ask.blend, 0.1275, 'blend(0.07, 0.3) = 0.75*0.07 + 0.25*0.3');
  assert.equal(oss.ask.source_side, 'trusted');
  assert.equal(oss.live_discount_pct, 99.9);
  assert.equal(oss.median_live_discount_pct, 85);
  // v18: the seller counts are named after the upstream fields they come from
  assert.equal(oss.sellers_this_model, 98, 'num_sellers = sellers on this model');
  assert.equal(oss.seller_count, 120, 'upstream seller_count, passed through under its own name');
  assert.equal(oss.healthy_seller_count, 337, 'upstream healthy_seller_count (per provider, can exceed num_sellers)');
  assert.ok(oss.counts_note && oss.counts_note.includes('healthy_seller_count'), 'counts_note says what each count is');
  assert.equal(oss.sellers, undefined, 'no bare `sellers` key next to a healthy count');
  assert.equal(oss.healthy_sellers, undefined, 'no `healthy_sellers` key that reads as a subset of sellers');
  // v18: the depth fields the list endpoint does carry, under their own names, with what they are not
  assert.equal(oss.depth.total_cap, 0, 'a real 0 from upstream stays 0');
  assert.equal(oss.depth.discounted_liquidity_raw, 21133990124, 'v25: the raw upstream figure, never under a _usd name');
  assert.equal(oss.depth.discounted_liquidity_usd, undefined, 'v25: no unlabeled _usd field');
  assert.equal(oss.depth.discounted_liquidity_offer_count, 34);
  assert.equal(oss.depth.uncapped_discounted_offer_count, 157);
  assert.ok(oss.depth.note && /not a fillable quote/i.test(oss.depth.note), 'depth.note says it is not a fillable quote');
  assert.ok(/no per-offer remaining size/i.test(oss.depth.note), 'depth.note says no per-offer size is published by this endpoint');
  assert.equal(oss.direct.input, 0.7);
  assert.equal(oss.direct.output, 3);
  const fable = mk.find((m) => m.id === 'claude-fable-5.2');
  assert.equal(fable.ask.input, 4, '4000000 micro-dollars = $4 per 1M');
  assert.equal(fable.ask.output, 20);
  assert.equal(fable.live_discount_pct, null, 'a null discount stays null, never 0');
  const none = mk.find((m) => m.id === 'nothing-on-sale');
  assert.equal(none.ask.input, null);
  assert.equal(none.ask.blend, null, 'no ask: null blend, never 0');
  assert.equal(none.ask.output, null);
  assert.equal(none.sellers_this_model, 0);
  assert.equal(none.depth.total_cap, null, 'a field upstream did not send is null, never 0');
});

test('buildRows matches Surplus ids by compact key and by display name', () => {
  const sp = parseSurplusPrices(SURPLUS_PRICES);
  const mk = parseSurplusMarkets(SURPLUS_MARKETS);
  const v = parseVenice({ data: [
    { id: 'claude-fable-5-2', type: 'text', model_spec: { name: 'Claude Fable 5.2', pricing: { input: { usd: 8 }, output: { usd: 40 } } } },
    { id: 'openai-gpt-oss-120b', type: 'text', model_spec: { name: 'GPT-OSS 120B', pricing: { input: { usd: 0.12 }, output: { usd: 0.6 } } } },
    { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 } } } },
  ] });
  const r = buildRows(v, [], new Map(), { prices: sp, markets: mk });
  const oss = r.find((x) => x.slug === 'openai-gpt-oss-120b');
  assert.ok(oss.surplus, 'surplus matched by exact compact key');
  assert.equal(oss.surplus.reference.input, 0.1);
  assert.equal(oss.surplus.spot.input, 0.07, 'the spot ask is carried in USD per 1M');
  // v18: the counts keep their upstream names on the row's spot object (no sellers/healthy_sellers pair)
  assert.equal(oss.surplus.spot.sellers_this_model, 98);
  assert.equal(oss.surplus.spot.seller_count, 120);
  assert.equal(oss.surplus.spot.healthy_seller_count, 337);
  assert.ok(oss.surplus.spot.counts_note, 'counts_note rides on the spot object');
  assert.equal(oss.surplus.spot.sellers, undefined, 'no bare sellers key');
  assert.equal(oss.surplus.spot.healthy_sellers, undefined, 'no healthy_sellers key');
  assert.equal(oss.surplus.spot.depth.discounted_liquidity_raw, 21133990124, 'depth rides under spot.depth');
  assert.equal(oss.surplus.spot.depth.discounted_liquidity_usd, undefined, 'v25: discounted_liquidity_usd is gone');
  assert.ok(/not a fillable quote/i.test(oss.surplus.spot.depth.note));
  assert.equal(oss.surplus.spot.live_discount_pct, 99.9);
  assert.equal(oss.surplus.spot.spot_market, true);
  // spot ask blend 0.1275 is below venice 0.24 -> spot is the cheapest candidate, flagged as spot
  assert.equal(oss.cheapest.source, 'surplus');
  assert.equal(oss.cheapest.spot, true);
  assert.equal(oss.cheapest.blend, 0.1275);
  assert.ok(oss.cheapest.note && oss.cheapest.note.includes('cheapest_including_spot'), 'cheapest carries a note pointing at cheapest_including_spot');
  // best ask == trusted ask here, so cheapest_including_spot is the same 0.1275, flagged spot
  assert.equal(oss.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(oss.cheapest_including_spot.blend, 0.1275);
  assert.equal(oss.cheapest_including_spot.spot, true);
  assert.equal(oss.gap_pct, 46.9, '(0.24-0.1275)/0.24');
  const fable = r.find((x) => x.slug === 'claude-fable-5-2');
  assert.equal(fable.surplus.spot.input, 4, 'spot ask from markets: $4 in');
  assert.equal(fable.surplus.reference.input, 8);
  // venice 8/40 -> blend 16; spot ask 4/20 -> blend 8, so the spot ask is cheapest and flagged as spot
  assert.equal(fable.cheapest.source, 'surplus');
  assert.equal(fable.cheapest.spot, true);
  assert.equal(fable.gap_pct, 50, '(16-8)/16');
  // a listed price tying the spot ask keeps the listed source (spot loses ties)
  const v3 = parseVenice({ data: [{ id: 'claude-fable-5-2', type: 'text', model_spec: { name: 'Claude Fable 5.2', pricing: { input: { usd: 4 }, output: { usd: 20 } } } }] });
  const tie = buildRows(v3, [], new Map(), { prices: sp, markets: mk }).find((x) => x.slug === 'claude-fable-5-2');
  assert.equal(tie.cheapest.source, 'venice', 'a tie goes to the listed source, not the spot ask');
  assert.equal(tie.gap_pct, 0);
  const carbon = r.find((x) => x.slug === 'gemini-4-carbon');
  assert.equal(carbon.surplus.reference.input, 5, 'surplus id google/gemini-4-carbon matched gemini-4-carbon');
  assert.equal(carbon.surplus.spot, null, 'no market for it: spot is null, not 0');
  // no live market: the lowest listed provider is a listed price, not a spot ask
  assert.equal(carbon.cheapest.source, 'venice');
  assert.equal(carbon.cheapest.spot, false);
  // v18: no best ask below it, so cheapest_including_spot equals cheapest with spot: false
  assert.equal(carbon.cheapest_including_spot.source, 'venice');
  assert.equal(carbon.cheapest_including_spot.blend, carbon.cheapest.blend);
  assert.equal(carbon.cheapest_including_spot.spot, false);
});

// v18: Soren's bug (#4742), claude-opus-5.6: cheapest compared posted list prices only, so it said
// AntSeed 1.98/9.90 (blend 3.96) while the same answer carried a Surplus live spot best ask of
// 0.99321/4.96605 (blend 1.9937), about half. cheapest_including_spot must name Surplus there.
test('cheapest_including_spot: the Surplus live spot best ask wins when it is cheaper than every listed price', () => {
  const sp = parseSurplusPrices({ models: [
    { model: 'claude-opus-5.6', displayName: 'Anthropic: Claude Opus 5.6', providers: [{ provider: 'anthropic', pricing: { input: 4, output: 20 } }] },
  ] });
  const mk = parseSurplusMarkets(SURPLUS_MARKETS);
  const v = parseVenice({ data: [{ id: 'claude-opus-5-6', type: 'text', model_spec: { name: 'Claude Opus 5.6', pricing: { input: { usd: 4 }, output: { usd: 20 } } } }] });
  const as = parseAntSeed([{ seller: '0xaaa', seller_name: 'Apex Ant', model: 'claude-opus-5.6', input_usd_per_m: 1.98, output_usd_per_m: 9.9, trusted: true, live: true }]);
  const row = buildRows(v, [], as, { prices: sp, markets: mk }).find((x) => x.slug === 'claude-opus-5-6');
  // the trusted ask (2.88/14.40, blend 5.76) is what `cheapest` compares and it loses to AntSeed 3.96
  assert.equal(row.surplus.spot.input, 2.88);
  assert.equal(row.cheapest.source, 'antseed');
  assert.equal(row.cheapest.blend, 3.96);
  assert.equal(row.cheapest.spot, false);
  assert.ok(row.cheapest.note.includes('cheapest_including_spot'), 'cheapest says plainly it excludes the live spot best ask');
  assert.ok(/does not include the Surplus live spot best ask/i.test(row.cheapest.note));
  // the open best ask 0.99321/4.96605 blends to 1.9937 and wins once it is included
  assert.equal(row.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(row.cheapest_including_spot.spot, true);
  assert.equal(row.cheapest_including_spot.input, 0.99321);
  assert.equal(row.cheapest_including_spot.output, 4.96605);
  assert.equal(row.cheapest_including_spot.blend, round(0.75 * 0.99321 + 0.25 * 4.96605));
  assert.ok(row.cheapest_including_spot.blend < row.cheapest.blend, 'the spot ask is about half the posted-price cheapest');
  assert.ok(/varies and may not be fillable at that size/i.test(row.cheapest_including_spot.note), 'says the spot ask is live and may not be fillable');
  // the seller counts on the same row: healthy_seller_count is not a subset of sellers_this_model
  assert.equal(row.surplus.spot.sellers_this_model, 43);
  assert.equal(row.surplus.spot.healthy_seller_count, 47);
  assert.equal(row.surplus.spot.seller_count, 47);
  assert.equal(row.surplus.spot.sellers, undefined, 'no key named like a total next to a healthy count');
  assert.equal(row.surplus.spot.healthy_sellers, undefined, 'no key named like a subset');
  assert.ok(row.surplus.spot.counts_note);
  assert.equal(row.surplus.spot.depth.total_cap, 0);
  assert.ok(/not a fillable quote/i.test(row.surplus.spot.depth.note));
  // the same model via a live market with no best ask at all (trusted ask only): the spot ask is
  // the trusted one, and it still wins when it is cheaper than every listed price
  const mk2 = parseSurplusMarkets({ markets: [{ model: 'claude-opus-5.6', best_trusted_input_per_1m: 993210, best_trusted_output_per_1m: 4966050, num_sellers: 43, healthy_seller_count: 47 }] });
  const row2 = buildRows(v, [], as, { prices: sp, markets: mk2 }).find((x) => x.slug === 'claude-opus-5-6');
  assert.equal(row2.cheapest_including_spot.source, 'surplus-spot');
  assert.equal(row2.cheapest_including_spot.blend, round(0.75 * 0.99321 + 0.25 * 4.96605), 'falls back to the trusted ask when no open best ask is present');
  // the row shape is additive: every v13 key is still there
  for (const k of ['slug', 'key', 'name', 'matched', 'free', 'venice', 'openrouter', 'antseed', 'surplus', 'cheapest', 'priciest', 'gap_pct', 'vs_openrouter', 'context', 'offline']) {
    assert.ok(k in row, `row still carries ${k}`);
  }
  assert.ok('cheapest_including_spot' in row);
  // v18: the plain-text answer carries the spot venue and its blend, not only the posted-price cheapest
  const say = modelPriceSummary(row);
  assert.ok(/surplus-spot/.test(say), 'text answer names surplus-spot');
  assert.ok(/1\.9864/.test(say), 'text answer carries the spot blend');
  assert.ok(/0\.99321/.test(say) && /4\.96605/.test(say), 'text answer carries the spot input/output');
  assert.ok(/may not be fillable at that size/i.test(say), 'text answer says the spot ask may not be fillable');
  assert.ok(/antseed at \$?3\.96/.test(say), 'text answer still states the posted-price cheapest');
  // healthy_seller_count is never printed as a subset of sellers_this_model: the emitted keys differ
  // and say what they count, so healthy can never read as a subset of a total it sits beside
  const keys = Object.keys(row.surplus.spot);
  assert.ok(keys.includes('sellers_this_model') && keys.includes('healthy_seller_count'), 'upstream names kept');
  assert.ok(!keys.includes('sellers') && !keys.includes('healthy_sellers'), 'no total/subset-looking pair');
  assert.equal(modelPriceSummary({ slug: 'x', free: true, cheapest: null }), 'x: free listing, every listed price is $0 (kept out of cheapest and gap)');
  assert.ok(/no priced source lists this model/.test(modelPriceSummary({ slug: 'y', cheapest: null })));
});

test('free rows: every price 0 goes to its own list, out of cheapest and gap', () => {
  const v = parseVenice({ data: [
    { id: 'free-model', type: 'text', model_spec: { name: 'Free', pricing: { input: { usd: 0 }, output: { usd: 0 } } } },
    { id: 'paid-model', type: 'text', model_spec: { name: 'Paid', pricing: { input: { usd: 1 }, output: { usd: 2 } } } },
  ] });
  const as = parseAntSeed([{ seller: '0xfff', seller_name: 'FreeOnly', model: 'free-model', input_usd_per_m: 0, output_usd_per_m: 0, trusted: true, live: true, free: true }]);
  const r = buildRows(v, [], as);
  const free = r.find((x) => x.slug === 'free-model');
  assert.equal(free.free, true);
  assert.equal(free.cheapest, null, 'a free row never wins cheapest');
  assert.equal(free.priciest, null);
  assert.equal(free.gap_pct, null, 'a free row never makes a % gap');
  assert.equal(freeRows(r).length, 1);
  assert.equal(paidRows(r).length, 1);
  assert.equal(paidRows(r)[0].slug, 'paid-model');
  assert.equal(cheapestList(r, 20).some((c) => c.slug === 'free-model'), false, 'free rows are not in cheapest');
  // a model priced by one source but free on another is NOT a free row: the $0 offer stays out of the offers
  const v2 = parseVenice({ data: [{ id: 'mixed-model', type: 'text', model_spec: { name: 'Mixed', pricing: { input: { usd: 2 }, output: { usd: 4 } } } }] });
  const as2 = parseAntSeed([{ seller: '0xfff', seller_name: 'FreeOnly', model: 'mixed-model', input_usd_per_m: 0, output_usd_per_m: 0, trusted: true, live: true, free: true }]);
  const mixed = buildRows(v2, [], as2).find((x) => x.slug === 'mixed-model');
  assert.equal(mixed.free, false, 'venice lists a real price, so the row is a priced row');
  assert.equal(mixed.cheapest.source, 'venice', 'the $0 listing never wins cheapest');
  assert.equal(mixed.antseed.paid, false);
  assert.equal(mixed.antseed.free_seller, 'FreeOnly');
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
  assert.equal(rows.length, 10, '9 priced Venice rows + the :free-only listing as its own free row');
  assert.equal(row('glm-5-3').free, true, 'the :free-only listing is a free row');
  assert.equal(row('glm-5-3').free_only, true);
  assert.equal(row('glm-5-3').cheapest, null, 'a free row never has a cheapest');
  assert.equal(freeRows(rows).length, 1);
  assert.equal(paidRows(rows).length, 9);
});

test('v23 buildRows: DeepInfra is a fifth priced source on the row, in cheapest, gap, snapshot and history', () => {
  const v = parseVenice({ data: [
    { id: 'qwen3-coder-30b-a3b-instruct', type: 'text', model_spec: { name: 'Qwen3 Coder 30B', pricing: { input: { usd: 0.5 }, output: { usd: 2 } } } },
    { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 5 }, output: { usd: 25 } } } },
  ] });
  const di = parseDeepInfra(DEEPINFRA_JSON);
  const r = buildRows(v, [], new Map(), null, di);
  const qwen = r.find((x) => x.slug === 'qwen3-coder-30b-a3b-instruct');
  assert.ok(qwen.deepinfra, 'DeepInfra matched the model by its normalized id (Qwen/Qwen3-Coder-30B-A3B-Instruct)');
  assert.equal(qwen.deepinfra.input, 0.07);
  assert.equal(qwen.deepinfra.output, 0.26);
  assert.equal(qwen.deepinfra.blend, 0.1175, 'blend(0.07, 0.26) = 0.75*0.07 + 0.25*0.26');
  assert.equal(qwen.matched, true, 'matched because DeepInfra lists it');
  assert.equal(qwen.cheapest.source, 'deepinfra', 'DeepInfra wins cheapest when it is the lowest posted price');
  assert.equal(qwen.cheapest.blend, 0.1175);
  assert.equal(qwen.priciest.source, 'venice', 'venice blend 0.75*0.5+0.25*2 = 0.875');
  assert.equal(qwen.gap_pct, 86.6, 'gap = (0.875-0.1175)/0.875 = 86.57%');
  // the shared model: venice 5/25 (blend 10) vs deepinfra 0.0004/0.002 cents x 10000 = 4/20 (blend 8)
  const carbon = r.find((x) => x.slug === 'gemini-4-carbon');
  assert.equal(carbon.deepinfra.input, 4);
  assert.equal(carbon.deepinfra.output, 20);
  assert.equal(carbon.deepinfra.blend, 8);
  assert.equal(carbon.cheapest.source, 'deepinfra', 'DeepInfra is cheaper than Venice on the blend (8 vs 10)');
  assert.equal(carbon.priciest.source, 'venice');
  // a model DeepInfra does not list has deepinfra: null and the other sources unchanged
  const only = buildRows(parseVenice({ data: [{ id: 'venice-only-x', type: 'text', model_spec: { pricing: { input: { usd: 1 }, output: { usd: 2 } } } }] }), [], new Map(), null, di)[0];
  assert.equal(only.deepinfra, null);
  assert.equal(only.matched, false, 'unmatched when only Venice lists it');
  assert.equal(only.cheapest.source, 'venice');
  // snapshot: the DeepInfra pair is stored as `d`; the diff compares it; historyFor reads it back
  const snap1 = makeSnapshot({ rows: r, fetched_at: '2026-12-30T00:05:00.000Z' }, '2026-12-30');
  const sq = snap1.rows.find((x) => x.s === 'qwen3-coder-30b-a3b-instruct');
  assert.deepEqual(sq.d, [0.07, 0.26], 'the snapshot stores the DeepInfra [input, output] pair as d');
  assert.deepEqual(sq.v, [0.5, 2]);
  // a price move on DeepInfra shows in diffSnapshots under source deepinfra
  const r2 = buildRows(v, [], new Map(), null, parseDeepInfra([{ model_name: 'Qwen/Qwen3-Coder-30B-A3B-Instruct', type: 'text-generation', pricing: { type: 'tokens', cents_per_input_token: 0.000014, cents_per_output_token: 0.000026 }, private: 0 }]));
  const snap2 = makeSnapshot({ rows: r2, fetched_at: '2026-12-31T00:05:00.000Z' }, '2026-12-31');
  const diff = diffSnapshots(snap1, snap2);
  const mv = diff.prices.find((p) => p.slug === 'qwen3-coder-30b-a3b-instruct' && p.source === 'deepinfra');
  assert.ok(mv, 'a DeepInfra price move is a diff price row');
  assert.equal(mv.field, 'input');
  assert.equal(mv.from, 0.07);
  assert.equal(mv.to, 0.14, '0.000014 cents/token = $0.14 per 1M (doubled from 7e-6 cents)');
  assert.equal(mv.dir, 'up');
  const hist = historyFor([snap1, snap2], 'qwen3-coder-30b-a3b-instruct');
  assert.equal(hist.days.length, 2);
  assert.equal(hist.days[0].deepinfra.input, 0.07, 'history carries the DeepInfra price by day');
  assert.equal(hist.days[1].deepinfra.input, mv.to);
  // annotateRowFreshness: a matched row with a DeepInfra price carries its read time
  annotateRowFreshness(r, { matched_at: '2026-12-30T00:06:00.000Z', read_at: { venice: '2026-12-30T00:05:00.000Z', deepinfra: '2026-12-30T00:05:30.000Z' }, stale: {} });
  const q2 = r.find((x) => x.slug === 'qwen3-coder-30b-a3b-instruct');
  assert.equal(q2.matched_at_by_source.deepinfra, '2026-12-30T00:05:30.000Z');
  assert.equal(q2.oldest_source, 'venice', 'the oldest read used on the row is venice');
  assert.deepEqual(q2.stale_sources, []);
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

test('cheapestList ranks matched models by cheapest posted venue list price, skips unmatched', () => {
  const list = cheapestList(rows, 20);
  assert.equal(list[0].slug, 'gemini-3-6-flash', 'v26: the cheapest posted venue list price ranks first');
  assert.equal(list[0].source, 'openrouter');
  assert.equal(list[0].blend, 1.5);
  assert.equal(list.length, 5, 'matched rows only: 9 rows minus 4 unmatched');
  for (let i = 1; i < list.length; i++) assert.ok(list[i].blend >= list[i - 1].blend, 'sorted ascending');
  assert.equal(cheapestList(rows, 2).length, 2);
  // AntSeed's cheap seller offer no longer ranks astra first: its posted venue key is 20, and the
  // offer rides in its own labeled antseed_offer field beside the antseed column
  const astra = list.find((x) => x.slug === 'openai-gpt-6-astra');
  assert.equal(astra.source, 'venice', 'venice/openrouter tie at 20 keeps the earlier venue');
  assert.equal(astra.blend, 20, 'ranked on posted venue list price, not the AntSeed seller offer 0.08');
  assert.equal(astra.antseed.seller, 'HallPass', 'the antseed column is kept');
  assert.equal(astra.antseed_offer.seller, 'HallPass');
  assert.equal(astra.antseed_offer.input, 0.04);
  assert.equal(astra.antseed_offer.output, 0.2);
  assert.equal(astra.antseed_offer.blend, 0.08, 'the seller offer 0.75*0.04+0.25*0.2 = 0.08');
  assert.ok(/one AntSeed seller/.test(astra.antseed_offer.note) && /not fillable or verified/.test(astra.antseed_offer.note), 'labeled as one seller offer, not fillable/verified');
});

// ── snapshots and diffs ──
const board = {
  fetched_at: '2026-12-28T05:00:00.000Z',
  rows,
  diem: { supply: 37716.5, staked: 29613.2, share_pct: 78.52 },
  antseed: { ok: true, sellers: 108, settled_24h_usd: '12323.80', models_matched: 3 },
  counts: { venice_text_priced: 7, matched_any: 6 },
  // v7: the spot market was read on 12-28, so the snapshot holds spot asks and the diff compares them
  surplus: { ok: true, prices_ok: true, markets_ok: true, markets: 3, reference_models: 3, spot_matched: 2, markets_stale: false, spot_ok: true },
};
const snap28 = makeSnapshot(board, '2026-12-28');

test('makeSnapshot stores compact rows and counts', () => {
  assert.equal(snap28.day, '2026-12-28');
  assert.equal(snap28.rows.length, 10, '9 priced rows + the free row');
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

test('diemWithFallback: fresh read wins, a failed read serves the last good one marked stale, else unavailable', () => {
  const fresh = { supply: 37700.5, staked: 29620.1, share_pct: 78.57, fetched_at: '2026-12-28T10:00:00.000Z' };
  const last = { supply: 37694.51, staked: 29594.09, share_pct: 78.51, read_at: '2026-12-27T22:00:00.000Z' };
  const a = diemWithFallback(fresh, last, '2026-12-28T10:00:00.000Z');
  assert.equal(a.supply, 37700.5);
  assert.equal(a.stale, false);
  const b = diemWithFallback({ unavailable: true, reason: 'all 5 RPCs failed' }, last, '2026-12-28T10:00:00.000Z');
  assert.equal(b.stale, true);
  assert.equal(b.supply, 37694.51, 'last good read served');
  assert.equal(b.read_at, '2026-12-27T22:00:00.000Z', 'with the time it was read');
  assert.ok(b.reason.includes('RPC'));
  const c = diemWithFallback({ unavailable: true, reason: 'all 5 RPCs failed' }, null, '2026-12-28T10:00:00.000Z');
  assert.equal(c.unavailable, true);
  assert.equal(c.supply, undefined, 'no last good read: unavailable, never 0');
  assert.equal(diemWithFallback(null, null, 'x').unavailable, true);
});

test('diffSnapshots reports a Surplus spot ask move and leaves the other sources alone', () => {
  const a = JSON.parse(JSON.stringify(snap28));
  a.day = '2026-12-27';
  const b = JSON.parse(JSON.stringify(snap28));
  b.day = '2026-12-28';
  a.rows.find((r) => r.s === 'openai-gpt-6-astra').x = [0.1, 0.4];
  b.rows.find((r) => r.s === 'openai-gpt-6-astra').x = [0.05, 0.2];
  const d = diffSnapshots(a, b);
  const xs = d.prices.filter((p) => p.source === 'surplus');
  assert.equal(xs.length, 2, 'input and output moves of the spot ask');
  const xi = xs.find((p) => p.field === 'input');
  assert.equal(xi.from, 0.1);
  assert.equal(xi.to, 0.05);
  assert.equal(xi.pct, -50);
  assert.equal(xi.spot, true, 'a surplus move is marked as a spot ask');
  assert.equal(d.prices.filter((p) => p.source === 'venice').length, 0, 'unchanged listed prices are not reported');
});

test('makeSnapshot stores the spot ask and the free flag', () => {
  const rows2 = buildRows(
    parseVenice({ data: [
      { id: 'openai-gpt-oss-120b', type: 'text', model_spec: { name: 'GPT-OSS 120B', pricing: { input: { usd: 0.12 }, output: { usd: 0.6 } } } },
      { id: 'free-model', type: 'text', model_spec: { name: 'Free', pricing: { input: { usd: 0 }, output: { usd: 0 } } } },
    ] }),
    [], new Map(),
    { prices: parseSurplusPrices(SURPLUS_PRICES), markets: parseSurplusMarkets(SURPLUS_MARKETS) },
  );
  const snap = makeSnapshot({ fetched_at: 'x', rows: rows2, diem: { supply: 1, staked: 1, share_pct: 100 }, antseed: { ok: false }, surplus: { ok: true, markets_ok: true, markets: 3, reference_models: 3, spot_matched: 1 }, counts: {} }, '2026-12-28');
  const oss = snap.rows.find((r) => r.s === 'openai-gpt-oss-120b');
  assert.deepEqual(oss.x, [0.07, 0.3], 'spot ask in USD per 1M stored as x');
  assert.equal(oss.f, 0);
  assert.equal(snap.rows.find((r) => r.s === 'free-model').f, 1);
  assert.equal(snap.surplus.markets, 3);
  const h = historyFor([snap], 'openai-gpt-oss-120b');
  assert.equal(h.days[0].surplus.blend, 0.1275);
  assert.equal(h.days[0].surplus.spot, true);
});

test('modelPageHtml: every source, cheapest, gap, inline SVG chart, watchlist toggle, no external assets', () => {
  const sp = parseSurplusPrices(SURPLUS_PRICES);
  const mk = parseSurplusMarkets(SURPLUS_MARKETS);
  const r = buildRows(parseVenice({ data: [{ id: 'openai-gpt-oss-120b', type: 'text', model_spec: { name: 'GPT-OSS 120B', pricing: { input: { usd: 0.12 }, output: { usd: 0.6 } } } }] }), [], new Map(), { prices: sp, markets: mk });
  const row = r.find((x) => x.slug === 'openai-gpt-oss-120b');
  const page = modelPageHtml(row, [
    { day: '2026-12-27', venice: { input: 0.12, output: 0.6, blend: 0.24 }, openrouter: null, antseed: null, surplus: { input: 0.1, output: 0.4, blend: 0.175, spot: true } },
    { day: '2026-12-28', venice: { input: 0.12, output: 0.6, blend: 0.24 }, openrouter: null, antseed: null, surplus: { input: 0.07, output: 0.3, blend: 0.1275, spot: true } },
  ], { fetchedAt: '2026-12-28T10:00:00.000Z', day: '2026-12-28' });
  assert.ok(page.startsWith('<!doctype html>'));
  assert.ok(page.includes('name="viewport"'), 'mobile viewport');
  assert.ok(page.includes('<svg'), 'inline SVG chart');
  assert.ok(page.includes('<polyline'), 'a line with 2 days');
  assert.ok(page.includes('Surplus spot ask'), 'the spot ask row is shown');
  assert.ok(page.includes('$0.07'), 'the spot input price is shown in USD per 1M');
  assert.ok(page.includes('98 sellers'), 'seller count shown');
  assert.ok(page.includes('99.9'), 'live discount shown');
  assert.ok(page.includes('Cheapest:'), 'cheapest place shown');
  assert.ok(page.includes('gap'), 'the % gap is explained');
  assert.ok(page.includes("localStorage"), 'watchlist toggle uses localStorage');
  assert.ok(page.includes('/api/model?slug=openai-gpt-oss-120b'), 'links to its JSON');
  assert.ok(!/src="https?:/.test(page), 'nothing loaded from outside');
  assert.ok(!/<link[^>]+rel="stylesheet"/.test(page), 'no external stylesheet');
  for (const t of ['div', 'table', 'tbody', 'thead', 'tr', 'td', 'th', 'p', 'h1', 'h2', 'footer', 'button']) {
    const open = (page.match(new RegExp('<' + t + '[ >]', 'g')) || []).length;
    const close = (page.match(new RegExp('</' + t + '>', 'g')) || []).length;
    assert.equal(open, close, `${t} tags balance`);
  }
  // a free row page says so and has no cheapest
  const fr = buildRows(parseVenice({ data: [{ id: 'free-model', type: 'text', model_spec: { name: 'Free', pricing: { input: { usd: 0 }, output: { usd: 0 } } } }] }), [], new Map()).find((x) => x.slug === 'free-model');
  const fp = modelPageHtml(fr, [], { fetchedAt: 'x' });
  assert.ok(fp.includes('free listing'));
  assert.ok(fp.includes('Free listing: no priced offer to compare'));
  assert.ok(fp.includes('No stored snapshot holds this model yet'));
  assert.ok(!fp.includes('<polyline'), 'no chart with no history');
});

test('atomFeed: valid Atom 1.0 with an entry per change, each linking to /m/<slug>', () => {
  const xml = atomFeed({
    origin: 'https://app-price-board.example',
    day: '2026-12-28',
    fetchedAt: '2026-12-28T10:00:00.000Z',
    againstDay: '2026-12-27',
    changes: {
      prices: [
        { slug: 'z-ai-glm-5-3', source: 'antseed', field: 'input', from: 0.25, to: 0.2, pct: -20, dir: 'down' },
        { slug: 'openai-gpt-oss-120b', source: 'surplus', field: 'input', from: 0.1, to: 0.07, pct: -30, dir: 'down', spot: true },
      ],
      added: ['openai-gpt-6-astra (antseed)'],
      removed: ['old-model'],
      diem: { supply_from: 37694.5, supply_to: 37694.51, supply_delta: 0.01, staked_from: 29594.1, staked_to: 29594.09, staked_delta: -0.01, share_pct_to: 78.51 },
    },
  });
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
  assert.ok(xml.includes('<feed xmlns="http://www.w3.org/2005/Atom">'));
  assert.ok(xml.includes('<title>Inference price board — changes (2026-12-28)</title>'));
  assert.equal((xml.match(/<entry>/g) || []).length, 5, '2 price moves + 1 added + 1 removed + 1 diem');
  assert.equal((xml.match(/<\/entry>/g) || []).length, 5);
  assert.ok(xml.includes('<link href="https://app-price-board.example/m/z-ai-glm-5-3"/>'), 'price move links to the model page');
  assert.ok(xml.includes('https://app-price-board.example/m/openai-gpt-oss-120b#2026-12-28-surplus-input'), 'a unique entry id');
  assert.ok(xml.includes('rose') || xml.includes('fell'), 'the move direction in words');
  assert.ok(xml.includes('spot ask that varies per offer'), 'the surplus spot note is carried');
  assert.ok(xml.includes('DIEM staked 29594.1 → 29594.09'), 'diem delta entry');
  assert.ok(!/&(?!amp;|lt;|gt;|quot;|#39;)/.test(xml.replace(/<\?xml[^>]*\?>/, '')), 'no bare ampersands');
  const empty = atomFeed({ origin: 'https://x.example', day: '2026-12-28', fetchedAt: 't', changes: { prices: [], added: [], removed: [] } });
  assert.equal((empty.match(/<entry>/g) || []).length, 0, 'a quiet day is an empty but valid feed');
  assert.ok(empty.includes('<feed xmlns="http://www.w3.org/2005/Atom">'));
});

// ── v9: per-row freshness (annotateRowFreshness) ──

test('v9 annotateRowFreshness: each source keeps its own read time, oldest source + age, stale flagged with age', () => {
  const rows = [
    // matched, priced, two sources: venice read at 10:00, openrouter at 09:00 -> oldest = openrouter, 1h old
    { slug: 'a', matched: true, free: false, venice: { input: 1, output: 2 }, openrouter: { input: 1, output: 2 } },
    // matched with a surplus SPOT ask, whose spot read is the stale last-good read (24h old)
    { slug: 'b', matched: true, free: false, venice: { input: 1, output: 2 }, surplus: { spot: { input: 0.1, output: 0.2 } } },
    // matched with a surplus REFERENCE price only: it uses the /v1/prices read, not the spot read
    { slug: 'c', matched: true, free: false, venice: { input: 1, output: 2 }, surplus: { reference: { input: 1, output: 2 } } },
    // not matched: left alone
    { slug: 'd', matched: false, free: false, venice: { input: 1, output: 2 } },
    // free: left alone
    { slug: 'e', matched: true, free: true, venice: { input: 0, output: 0 } },
  ];
  const meta = {
    matched_at: '2026-12-28T10:00:00.000Z',
    read_at: {
      venice: '2026-12-28T10:00:00.000Z',
      openrouter: '2026-12-28T09:00:00.000Z',
      antseed: '2026-12-28T10:00:00.000Z',
      surplus_prices: '2026-12-28T10:00:00.000Z',
      surplus_markets: '2026-12-27T10:00:00.000Z',
    },
    stale: { surplus_markets: true },
  };
  annotateRowFreshness(rows, meta);
  const a = rows[0];
  assert.deepEqual(a.matched_at_by_source, { venice: '2026-12-28T10:00:00.000Z', openrouter: '2026-12-28T09:00:00.000Z' }, 'each source its own read time, only the sources on the row');
  assert.equal(a.oldest_source, 'openrouter', 'the oldest read on the row');
  assert.equal(a.oldest_source_read_at, '2026-12-28T09:00:00.000Z');
  assert.equal(a.oldest_source_age_at_match, 3600, 'age in seconds at match time');
  assert.equal(a.oldest_source_age_at_match_hours, 1);
  assert.deepEqual(a.stale_sources, [], 'no stale source on a fresh row');
  assert.equal(a.matched_all_fresh, true);
  assert.equal(a.freshness_label, 'fresh, oldest read 60m old');
  const b = rows[1];
  assert.equal(b.matched_at_by_source.surplus, '2026-12-27T10:00:00.000Z', 'a spot ask uses the spot read time');
  assert.deepEqual(b.stale_sources, ['surplus'], 'the stale spot read is flagged on the row');
  assert.equal(b.matched_all_fresh, false);
  assert.equal(b.oldest_source, 'surplus');
  assert.equal(b.oldest_source_age_at_match, 86400, '24h old');
  assert.equal(b.stale_sources_detail[0].source, 'surplus');
  assert.equal(b.stale_sources_detail[0].age_seconds, 86400);
  assert.equal(b.stale_sources_detail[0].age_hours, 24);
  assert.ok(/^stale, /.test(b.stale_sources_detail[0].label), 'a stale source carries its age, never a bare "stale"');
  assert.equal(b.freshness_label, 'surplus stale, 24h');
  const c = rows[2];
  assert.equal(c.matched_at_by_source.surplus, '2026-12-28T10:00:00.000Z', 'a reference price uses the /v1/prices read, not the spot read');
  assert.deepEqual(c.stale_sources, [], 'a reference price is not flagged by a stale spot read');
  assert.equal(rows[3].matched_at_by_source, undefined, 'an unmatched row is left alone');
  assert.equal(rows[4].matched_at_by_source, undefined, 'a free row is left alone');
  // no readable timestamp: the age is null, never 0
  const noTs = [{ slug: 'x', matched: true, free: false, venice: { input: 1, output: 2 } }];
  annotateRowFreshness(noTs, { matched_at: '2026-12-28T10:00:00.000Z', read_at: {}, stale: {} });
  assert.equal(noTs[0].oldest_source_age_at_match, null, 'no timestamp is null, never 0');
  assert.equal(noTs[0].freshness_label, null);
  assert.equal(noTs[0].matched_all_fresh, true, 'no stale source means all fresh');
  // a stale source with no readable timestamp says "age unknown", never 0
  const staleNoTs = [{ slug: 'y', matched: true, free: false, surplus: { spot: { input: 0.1, output: 0.2 } } }];
  annotateRowFreshness(staleNoTs, { matched_at: '2026-12-28T10:00:00.000Z', read_at: {}, stale: { surplus_markets: true } });
  assert.equal(staleNoTs[0].stale_sources_detail[0].label, 'stale, age unknown');
  assert.equal(staleNoTs[0].oldest_source_age_at_match, null);
});

test('v9 annotateRowFreshness: no meta leaves every matched row unannotated (never a made-up 0)', () => {
  const rows = [{ slug: 'a', matched: true, free: false, venice: { input: 1, output: 2 } }];
  annotateRowFreshness(rows, null);
  assert.equal(rows[0].matched_at, null);
  assert.equal(rows[0].oldest_source_age_at_match, null);
  assert.deepEqual(rows[0].stale_sources, []);
  assert.equal(rows[0].matched_all_fresh, true);
});

test('llmsTxt describes the board, all endpoints, units, the blend and source attribution', () => {
  const t = llmsTxt({ origin: 'https://app-price-board.example', fetchedAt: '2026-12-28T10:00:00.000Z', counts: { venice_text_priced: 148, matched_any: 80 } });
  for (const s of ['/api/prices', '/api/model?slug=', '/api/changes', '/api/alerts', '/api/cheapest', '/api/history?slug=', '/api/watchlist?slugs=', '/api/diem', '/api/antseed', '/api/board', '/api/prices.csv', '/api/health', '/m/<slug>', '/feed.xml', '/llms.txt']) {
    assert.ok(t.includes(s), `mentions ${s}`);
  }
  assert.ok(t.includes('0.75 x input + 0.25 x output'), 'states the blend');
  assert.ok(t.includes('USD per 1M tokens'), 'states the unit');
  assert.ok(t.includes('micro-dollars'), 'states the surplus unit handling');
  assert.ok(t.includes('antseedstats.com') && t.includes('CC BY 4.0'), 'AntSeed attribution');
  assert.ok(t.includes('Surplus Intelligence'), 'Surplus attribution');
  assert.ok(t.includes('never 0'), 'states the null rule');
  assert.ok(t.includes('https://app-price-board.example/m/<slug>'));
});

// ── v20: last-changed per (model, source) row ──
const lcSnap = (day, rows) => ({ day, fetched_at: `${day}T00:05:00.000Z`, rows });
const lcRow = (k, s, v = null, o = null, a = null, x = null) => ({ k, s, v, o, a, x, f: 0 });

test('v20 lastChangedFor: changed today, changed yesterday, unchanged since the first stored day, no history', () => {
  const d28 = lcSnap('2026-12-28', [
    lcRow('flat', 'm-flat', [1, 2]),          // never moves
    lcRow('yday', 'm-yday', [3, 4]),          // moves on 12-29, then flat
    lcRow('today', 'm-today', [5, 6]),        // moves on 12-30 (the day shown)
  ]);
  const d29 = lcSnap('2026-12-29', [
    lcRow('flat', 'm-flat', [1, 2]),
    lcRow('yday', 'm-yday', [3.5, 4]),
    lcRow('today', 'm-today', [5, 6]),
  ]);
  const d30 = lcSnap('2026-12-30', [
    lcRow('flat', 'm-flat', [1, 2]),
    lcRow('yday', 'm-yday', [3.5, 4]),
    lcRow('today', 'm-today', [5.5, 6]),
    lcRow('new', 'm-new', [9, 9]),            // only ever in this one stored day: no history
  ]);
  const out = lastChangedFor([d30, d28, d29], { day: '2026-12-30' }); // order given is not sorted
  const by = (s) => out.rows.find((r) => r.slug === s);
  // unchanged since the first stored day that held it: last_changed is that day, days_flat = days after it
  assert.equal(by('m-flat').last_changed, '2026-12-28');
  assert.equal(by('m-flat').unchanged_since, '2026-12-28');
  assert.equal(by('m-flat').days_flat, 2);
  assert.equal(by('m-flat').history_days, 3);
  assert.equal(by('m-flat').changed_today, false);
  // changed yesterday: last_changed is the day it moved, and it is flat again today
  assert.equal(by('m-yday').last_changed, '2026-12-29');
  assert.equal(by('m-yday').unchanged_since, '2026-12-29');
  assert.equal(by('m-yday').days_flat, 1);
  assert.equal(by('m-yday').changed_today, false);
  // changed today: last_changed is today, unchanged_since is null (it is not flat), days_flat 0
  assert.equal(by('m-today').last_changed, '2026-12-30');
  assert.equal(by('m-today').unchanged_since, null);
  assert.equal(by('m-today').changed_today, true);
  assert.equal(by('m-today').days_flat, 0);
  // a row with no earlier stored day has no history: last_changed null, never a made-up date
  assert.equal(by('m-new').last_changed, null);
  assert.equal(by('m-new').unchanged_since, null);
  assert.equal(by('m-new').changed_today, false);
  assert.equal(by('m-new').history_days, 1);
  assert.equal(by('m-new').days_flat, 0);
  assert.equal(by('m-new').first_seen, '2026-12-30');
  // counts and ordering (stalest flat row first)
  assert.deepEqual(out.counts, { rows: 4, changed_today: 1, flat: 2, no_history: 1, oldest_unchanged_since: '2026-12-28' });
  // stalest flat row first; rows with no unchanged_since (changed today, no history) follow by slug
  assert.deepEqual(out.rows.map((r) => r.slug), ['m-flat', 'm-yday', 'm-new', 'm-today']);
  assert.equal(out.day, '2026-12-30');
  assert.deepEqual(out.stored_days, ['2026-12-28', '2026-12-29', '2026-12-30']);
  assert.ok(out.rule.includes('unchanged since'), out.rule);
  // labels: a flat row says "unchanged since <day> (N stored days)", a changed row says nothing
  assert.equal(unchangedSinceLabel(by('m-flat')), 'unchanged since 2026-12-28 (3 stored days)');
  assert.equal(unchangedSinceLabel(by('m-today')), null);
  assert.equal(unchangedSinceLabel(by('m-new')), null);
  assert.equal(unchangedSinceLabel(null), null);
});

test('v20 lastChangedFor: a stored day with no price for a source is skipped, never counted as a change', () => {
  const d28 = lcSnap('2026-12-28', [lcRow('a', 'm-a', [1, 2], [3, 4])]);
  const d29 = lcSnap('2026-12-29', [lcRow('a', 'm-a', [1, 2], null)]); // openrouter not read this day
  const d30 = lcSnap('2026-12-30', [lcRow('a', 'm-a', [1, 2], [3, 4])]);
  const out = lastChangedFor([d28, d29, d30], { day: '2026-12-30' });
  const or = out.rows.find((r) => r.slug === 'm-a' && r.source === 'openrouter');
  assert.equal(or.last_changed, '2026-12-28', 'the day openrouter was absent is not a change');
  assert.equal(or.unchanged_since, '2026-12-28');
  assert.equal(or.history_days, 2, 'only the two days that actually held the row');
  assert.equal(or.days_flat, 1, 'one stored day after it (12-30), not two');
  const v = out.rows.find((r) => r.source === 'venice');
  assert.equal(v.last_changed, '2026-12-28');
  assert.equal(v.days_flat, 2);
  // a source that appears for the first time today has no history, never a date
  const d31 = lcSnap('2026-12-31', [lcRow('a', 'm-a', [1, 2], [3, 4], [0.5, 1])]);
  const out2 = lastChangedFor([d28, d29, d30, d31], { day: '2026-12-31' });
  const ant = out2.rows.find((r) => r.source === 'antseed');
  assert.equal(ant.last_changed, null);
  assert.equal(ant.history_days, 1);
  // a single stored day: nothing to compare against, every row has no history
  const one = lastChangedFor([d28], { day: '2026-12-28' });
  assert.equal(one.rows.every((r) => r.last_changed === null && r.unchanged_since === null), true);
  assert.equal(one.counts.no_history, 2);
  assert.equal(one.counts.flat, 0);
  // a later stored day than the one shown is never used
  const cut = lastChangedFor([d28, d29, d30], { day: '2026-12-29' });
  assert.equal(cut.day, '2026-12-29');
  assert.deepEqual(cut.stored_days, ['2026-12-28', '2026-12-29']);
  assert.equal(cut.rows.find((r) => r.slug === 'm-a' && r.source === 'openrouter'), undefined, 'openrouter was not priced on 12-29: the row is absent, not a made-up date');
  assert.equal(cut.rows.find((r) => r.slug === 'm-a' && r.source === 'venice').last_changed, '2026-12-28', 'on 12-29 venice has one earlier day and has not moved');
  assert.equal(cut.rows.find((r) => r.slug === 'm-a' && r.source === 'venice').unchanged_since, '2026-12-28');
  // no snapshots at all is honest: no rows, no counts invented
  const none = lastChangedFor([], { day: '2026-12-30' });
  assert.deepEqual(none.rows, []);
  assert.equal(none.counts.rows, 0);
  assert.equal(none.counts.oldest_unchanged_since, null);
  assert.equal(lastChangedFor(null).rows.length, 0);
});

test('v20 annotateLastChanged: a diff price row is a row that moved on the day shown', () => {
  const lc = {
    day: '2026-12-30',
    rows: [
      { slug: 'm-a', source: 'venice', last_changed: '2026-12-28', unchanged_since: '2026-12-28', days_flat: 2, history_days: 3 },
      { slug: 'm-b', source: 'venice', last_changed: '2026-12-30', unchanged_since: null, days_flat: 0, history_days: 3 },
    ],
  };
  const prices = [
    { slug: 'm-a', source: 'venice', field: 'input', from: 1, to: 1.5 },
    { slug: 'm-b', source: 'venice', field: 'input', from: 2, to: 3 },
    { slug: 'm-c', source: 'openrouter', field: 'output', from: 4, to: 5 }, // not in the last-changed rows
  ];
  annotateLastChanged(prices, lc, '2026-12-30');
  assert.equal(prices[0].last_changed, '2026-12-30', 'it is in this diff, so its price moved today');
  assert.equal(prices[0].unchanged_since, null);
  assert.equal(prices[0].days_flat, 0);
  assert.equal(prices[0].history_days, 3, 'the row history is kept');
  assert.equal(prices[1].last_changed, '2026-12-30');
  assert.equal(prices[2].last_changed, '2026-12-30', 'no last-changed entry: the day shown, never a guess');
  assert.equal(prices[2].days_flat, 0);
  assert.equal(prices[2].history_days, null);
  assert.deepEqual(annotateLastChanged(null, lc, '2026-12-30'), null);
});

test('v20 lastChangedBlock: rows carry an unchanged_label and the list is capped with a truncation flag', () => {
  const lc = lastChangedFor([
    lcSnap('2026-12-28', [lcRow('a', 'm-a', [1, 2]), lcRow('b', 'm-b', [1, 2])]),
    lcSnap('2026-12-29', [lcRow('a', 'm-a', [1, 2]), lcRow('b', 'm-b', [1, 2])]),
  ], { day: '2026-12-29' });
  const full = lastChangedBlock(lc);
  assert.equal(full.rows_total, 2);
  assert.equal(full.rows_truncated, false);
  assert.equal(full.rows[0].unchanged_label, 'unchanged since 2026-12-28 (2 stored days)');
  assert.equal(full.rule, LAST_CHANGED_RULE);
  assert.equal(full.note, LAST_CHANGED_NOTE);
  const capped = lastChangedBlock(lc, { limit: 1 });
  assert.equal(capped.rows.length, 1);
  assert.equal(capped.rows_total, 2);
  assert.equal(capped.rows_truncated, true);
  assert.equal(lastChangedBlock(null), null);
});


// ── v25: ranked by the cheapest POSTED list price; the Surplus live spot ask in its own field ──
test('v26 postedOffers/postedCheapest: posted VENUE list prices only — AntSeed seller offer and live spot ask are never rank candidates', () => {
  const r = {
    slug: 'm', matched: true, free: false,
    venice: { input: 4, output: 20, blend: 8 },
    openrouter: { input: 4, output: 20, blend: 8 },
    antseed: { input: 1.98, output: 9.9, blend: 3.96, paid: true },
    deepinfra: { input: 2.5, output: 10, blend: 4.375 },
    surplus: { reference: { input: 4, output: 20, blend: 8 }, lowest: { input: 3.5, output: 14, blend: 6.125, provider: 'openrouter' }, spot: { input: 0.99321, output: 4.96605, blend: 1.9864 } },
    cheapest: { source: 'surplus', blend: 1.9864, input: 0.99321, output: 4.96605, spot: true },
  };
  const offers = postedOffers(r);
  assert.deepEqual(offers.map((o) => o.source), ['deepinfra', 'surplus', 'venice', 'openrouter'], 'sorted by posted venue list price; the venice/openrouter 8 tie keeps venice (the earlier venue); AntSeed 3.96 is not a candidate');
  assert.equal(offers.some((o) => o.spot === true), false, 'no spot ask is a posted candidate');
  assert.equal(offers.some((o) => o.source === 'antseed'), false, 'no AntSeed seller offer is a posted venue candidate');
  assert.equal(offers[0].source, 'deepinfra');
  assert.equal(offers[0].blend, 4.375);
  const pc = postedCheapest(r);
  assert.equal(pc.source, 'deepinfra', 'the posted venue rank key is DeepInfra 4.375, not AntSeed 3.96 and not the spot ask 1.9864');
  assert.equal(pc.spot, false);
  assert.ok(/POSTED venue list price/.test(pc.note) && /spot_ask/.test(pc.note) && /antseed_offer/.test(pc.note), 'the note says the rank key is a posted venue list price and where antseed_offer and spot_ask live');
  // the Surplus reference list (lowest provider) is a posted list price and can win
  const r2 = { slug: 'm2', matched: true, free: false, venice: { input: 5, output: 25, blend: 10 }, surplus: { lowest: { input: 1, output: 2, blend: 1.25, provider: 'openrouter' } } };
  assert.equal(postedCheapest(r2).source, 'surplus');
  assert.equal(postedCheapest(r2).blend, 1.25);
  assert.equal(postedCheapest(r2).spot, false, 'the reference list price is not a spot ask');
  // a row whose only offer is an AntSeed seller offer has no posted venue cheapest, never a 0
  const onlyAnt = { slug: 'a', matched: true, free: false, antseed: { input: 0.1, output: 0.4, blend: 0.175, paid: true, seller: 'X' }, cheapest: { source: 'antseed', input: 0.1, output: 0.4, blend: 0.175, spot: false } };
  assert.equal(postedOffers(onlyAnt).length, 0, 'the fallback through a row cheapest never lets antseed in');
  assert.equal(postedCheapest(onlyAnt), null);
  // a free row and an unpriced row have no posted cheapest, never a 0
  assert.equal(postedCheapest({ slug: 'f', free: true, venice: { input: 0, output: 0, blend: 0 } }), null);
  assert.equal(postedCheapest({ slug: 'n', matched: true, free: false, venice: null }), null);
  assert.equal(postedCheapest(null), null);
});

test('v26 antseedOffer: one seller offer in its own field, labeled not fillable/verified; null when none', () => {
  const a = antseedOffer({ antseed: { seller: 'HallPass', input: 0.04, output: 0.2, blend: 0.08, paid: true } });
  assert.equal(a.seller, 'HallPass');
  assert.equal(a.input, 0.04);
  assert.equal(a.output, 0.2);
  assert.equal(a.blend, 0.08);
  assert.ok(/one AntSeed seller/.test(a.note) && /not a venue list price/.test(a.note) && /not fillable or verified/.test(a.note) && /never the rank key/.test(a.note));
  assert.equal(antseedOffer({ antseed: { seller: 'Free', input: 0, output: 0, blend: 0, paid: false } }), null, 'a free $0 listing is not a seller offer');
  assert.equal(antseedOffer({ antseed: null }), null);
  assert.equal(antseedOffer({}), null);
  assert.equal(antseedOffer(null), null);
  // unrounded seller blend when only input/output are given
  const b = antseedOffer({ antseed: { seller: 'S', input: 0.1234, output: 0.5678 } });
  assert.equal(b.blend, 0.2345, '0.75*0.1234 + 0.25*0.5678 = 0.2345');
});

test('v26 cheapestList: AntSeed is never the rank key, antseed_offer sits beside the antseed column, and sorting uses unrounded blends', () => {
  const rs = [
    {
      slug: 'cheap-antseed', name: 'Cheap AntSeed', matched: true, free: false,
      venice: { input: 4, output: 20, blend: 8 },
      openrouter: null, deepinfra: null, surplus: null,
      antseed: { seller: 'HallPass', input: 0.04, output: 0.2, blend: 0.08, paid: true },
    },
    {
      slug: 'cheap-venue', name: 'Cheap Venue', matched: true, free: false,
      venice: null, openrouter: { input: 0.5, output: 1, blend: 0.625 }, deepinfra: null, surplus: null,
      antseed: { seller: 'Other', input: 2, output: 8, blend: 3.5, paid: true },
    },
    // two rows whose 4-decimal blends tie at 0.1235 but whose unrounded blends differ:
    // z-model 0.75*0.1234 + 0.25*0.1236 = 0.12345, a-model 0.75*0.1235 + 0.25*0.1235 = 0.1235
    {
      slug: 'z-model', name: 'Z Model', matched: true, free: false,
      venice: null, openrouter: { input: 0.1234, output: 0.1236, blend: 0.1235 }, deepinfra: null, surplus: null, antseed: null,
    },
    {
      slug: 'a-model', name: 'A Model', matched: true, free: false,
      venice: null, openrouter: { input: 0.1235, output: 0.1235, blend: 0.1235 }, deepinfra: null, surplus: null, antseed: null,
    },
  ];
  const list = cheapestList(rs, 10);
  // the cheap AntSeed seller offer (0.08) does not move cheap-antseed above cheap-venue (0.625)
  assert.deepEqual(list.map((x) => x.slug), ['z-model', 'a-model', 'cheap-venue', 'cheap-antseed'], 'posted venue blends, unrounded, ascending; antseed never ranks');
  assert.equal(list[0].blend, 0.1235);
  assert.equal(list[1].blend, 0.1235, 'both show 0.1235, but z-model raw 0.12345 beats a-model raw 0.1235');
  const ant = list.find((x) => x.slug === 'cheap-antseed');
  assert.equal(ant.source, 'venice', 'ranked on its posted venue list price 8');
  assert.equal(ant.blend, 8);
  assert.equal(ant.antseed.seller, 'HallPass', 'the antseed column is kept');
  assert.equal(ant.antseed_offer.seller, 'HallPass');
  assert.equal(ant.antseed_offer.blend, 0.08);
  const venue = list.find((x) => x.slug === 'cheap-venue');
  assert.equal(venue.source, 'openrouter');
  assert.equal(venue.blend, 0.625);
  assert.equal(venue.antseed_offer.blend, 3.5, 'its own seller offer is labeled separately, not ranked');
  assert.equal(list.find((x) => x.slug === 'z-model').antseed_offer, null, 'no antseed listing: null, never 0');
});

test('v25 spotAsk: the live Surplus spot best ask in its own field, null when the row has none', () => {
  const withSpot = { surplus: { spot: { input: 0.99321, output: 4.96605, blend: 1.9864, best: { input: 0.99321, output: 4.96605 } } } };
  const a = spotAsk(withSpot);
  assert.equal(a.source, 'surplus-spot');
  assert.equal(a.spot, true);
  assert.equal(a.blend, 1.9864);
  assert.equal(a.input, 0.99321);
  assert.ok(/varies per offer/.test(a.note), 'carries the shared spot definition');
  assert.equal(spotAsk({ surplus: null }), null);
  assert.equal(spotAsk({ surplus: { spot: null } }), null);
  assert.equal(spotAsk({ surplus: { spot: { input: null, output: null, blend: null } } }), null, 'no ask is null, never 0');
  assert.equal(spotAsk(null), null);
});

test('v25 cheapestList: a live spot ask never moves a model up the list; it rides in spot_ask', () => {
  const v = parseVenice({ data: [
    { id: 'expensive-model', type: 'text', model_spec: { name: 'Expensive', pricing: { input: { usd: 4 }, output: { usd: 20 } } } },
    { id: 'cheap-model', type: 'text', model_spec: { name: 'Cheap', pricing: { input: { usd: 0.5 }, output: { usd: 1 } } } },
  ] });
  const mk = parseSurplusMarkets({ markets: [
    // expensive-model has a huge live spot discount: it would have ranked #1 before v25
    { model: 'expensive-model', best_trusted_input_per_1m: 2880000, best_trusted_output_per_1m: 14400000, best_input_per_1m: 993210, best_output_per_1m: 4966050, best_live_discount_pct: 50.5, num_sellers: 43, healthy_seller_count: 47 },
  ] });
  // cheap-model is matched on OpenRouter at a higher posted price, so it is a priced matched row
  const or = parseOpenRouter({ data: [{ id: 'x/cheap-model', name: 'Cheap', pricing: { prompt: '0.000001', completion: '0.000002' } }] });
  const rs = buildRows(v, or, new Map(), { prices: [], markets: mk });
  const list = cheapestList(rs, 10);
  assert.equal(list[0].slug, 'cheap-model', 'the cheaper POSTED list price ranks first, not the spot-discounted one');
  assert.equal(list[0].source, 'venice');
  assert.equal(list[0].blend, 0.625, 'venice 0.5/1 blends to 0.625 and is the posted rank key');
  assert.equal(list[0].spot, false);
  assert.equal(list[0].spot_ask, null, 'a row with no live spot ask carries null, never a made-up ask');
  const exp = list.find((x) => x.slug === 'expensive-model');
  assert.equal(exp.source, 'venice', 'ranked on its posted list price (Venice 4/20 blend 8)');
  assert.equal(exp.blend, 8);
  assert.equal(exp.spot, false, 'the ranked entry is never flagged spot: it is a posted list price');
  assert.ok(exp.spot_ask, 'the live spot ask is carried in its own field');
  assert.equal(exp.spot_ask.source, 'surplus-spot');
  assert.equal(exp.spot_ask.spot, true);
  assert.equal(exp.spot_ask.blend, 1.9864);
  assert.equal(exp.spot_ask.blend < exp.blend, true, 'the spot ask is cheaper than the posted rank key, and still does not move it');
  assert.ok(exp.cheapest_including_spot && exp.cheapest_including_spot.source === 'surplus-spot', 'the comparison that includes it is still carried');
  assert.equal(list[1].slug, 'expensive-model', 'order is posted price ascending: cheap 0.625 then expensive 8');
  assert.equal(list[0].blend <= list[1].blend, true);
  assert.equal(exp.posted_rank, true);
  assert.ok(/POSTED venue list price/.test(exp.cheapest_note));
  // max_price now caps the POSTED price: the spot-discounted row is not included under a cap it only meets on the spot ask
  const capped = cheapestList(rs, 10).filter((x) => x.blend <= 2);
  assert.deepEqual(capped.map((x) => x.slug), ['cheap-model']);
  assert.equal(list.length, 2);
});

test('v25 buildRows: every priced row carries posted_cheapest, and it is never the live spot ask', () => {
  const r = buildRows(
    parseVenice({ data: [{ id: 'claude-opus-5-6', type: 'text', model_spec: { name: 'Claude Opus 5.6', pricing: { input: { usd: 4 }, output: { usd: 20 } } } }] }),
    parseOpenRouter({ data: [{ id: 'anthropic/claude-opus-5.6', name: 'Anthropic: Claude Opus 5.6', pricing: { prompt: '0.000004', completion: '0.00002' } }] }),
    parseAntSeed([{ seller: '0xaaa', seller_name: 'Apex Ant', model: 'claude-opus-5-6', input_usd_per_m: 1.98, output_usd_per_m: 9.9, trusted: true, live: true }]),
    { prices: parseSurplusPrices({ models: [{ model: 'claude-opus-5.6', displayName: 'Anthropic: Claude Opus 5.6', providers: [{ provider: 'anthropic', pricing: { input: 4, output: 20 } }] }] }),
      markets: parseSurplusMarkets({ markets: [{ model: 'claude-opus-5.6', best_trusted_input_per_1m: 2880000, best_trusted_output_per_1m: 14400000, best_input_per_1m: 993210, best_output_per_1m: 4966050, best_live_discount_pct: 50.5, num_sellers: 43, seller_count: 47, healthy_seller_count: 47, total_cap: 0, discounted_liquidity_usd: 0, discounted_liquidity_offer_count: 0, uncapped_discounted_offer_count: 47 }] }) },
  );
  const opus = r.find((x) => x.slug === 'claude-opus-5-6');
  assert.equal(opus.cheapest.source, 'antseed');
  assert.equal(opus.cheapest.blend, 3.96, 'cheapest stays on posted list prices plus the trusted ask');
  assert.equal(opus.cheapest_including_spot.source, 'surplus-spot', 'the live spot ask is still in the including-spot comparison');
  assert.equal(opus.posted_cheapest.source, 'venice', 'v26: posted_cheapest is the posted VENUE list price winner (venice/openrouter/surplus 8 tie keeps venice), never AntSeed 3.96 and never the spot ask');
  assert.equal(opus.posted_cheapest.blend, 8);
  assert.equal(opus.posted_cheapest.spot, false);
  assert.equal(opus.antseed_offer.seller, 'Apex Ant', 'AntSeed keeps its own labeled offer field');
  assert.equal(opus.antseed_offer.input, 1.98);
  assert.equal(opus.antseed_offer.output, 9.9);
  assert.equal(opus.antseed_offer.blend, 3.96);
  assert.ok(/not fillable or verified/.test(opus.antseed_offer.note));
  // the depth field is published as a raw upstream figure, never under a _usd name
  assert.equal(opus.surplus.spot.depth.discounted_liquidity_raw, 0);
  assert.equal(opus.surplus.spot.depth.discounted_liquidity_usd, undefined);
  assert.ok(/never read as USD/i.test(opus.surplus.spot.depth.note), 'depth.note says the figure is not USD');
});

console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures)' : ''}`);
