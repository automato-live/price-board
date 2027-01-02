// test/v59.test.mjs — price-board v59: the daily finding pick is the BIGGEST posted-list price
// move, matching /api/daily-brief's biggest.
//
// What v58 got wrong on the live 01-02 pair: /api/finding picked deepseek-v4-1-flash-1214 (a
// BASKET model: Surplus input cut $0.1112 -> $0.11, -1.1%) while /api/daily-brief's biggest move
// was gemini-3-8-flash (a NON-basket model: OpenRouter output doubled 4.125 -> 8.25, +100%) and the
// brief's headline named gemini-3-8-flash. v58 only looked outside the basket when NO basket model
// had a posted-list move, and it ranked outside moves by |USD delta|.
//
// What this file covers:
//   1. the 01-02 live case: a non-basket +100% move beats a basket -1.1% cut — the pick is
//      gemini-3-8-flash, pick_kind posted_list_venue_price_move, named_move OpenRouter output
//      4.125 -> 8.25 (+100%), pick_scope outside_basket, posted_list_move_pool ranks both models;
//   2. pct ties are broken by the largest |USD delta|, then by model slug (A to Z);
//   3. direction is not a factor: a cut with the larger |pct| beats a raise (and vice versa);
//   4. the both-days rule and the power-of-ten guard still apply to non-basket models;
//   5. a quiet day (no posted-list price moved anywhere) still fires the v56 widest-spread
//      fallback and reports posted_list_move_pool.models 0;
//   6. worker: /api/finding and /api/daily-brief named_finding are the same pick (the brief's
//      biggest move is the finding's pick), and /card/finding.svg titles gemini-3-8-flash;
//   7. version 60.0.0 wiring, docs name v59 / posted_list_move_pool, npm test runs this file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dailyFinding, postedListNamedMove, postedListMoveRank, comparePostedListMoveCandidates,
  FINDING_PL_MOVE_PICK_KIND, FINDING_PL_MOVE_PICK_REASON, FINDING_PL_MOVE_RANK_RULE,
  FINDING_PICK_RULE, FINDING_QUIET_DAY_KIND,
} from '../worker/finding.js';
import { dailyBrief } from '../worker/brief.js';
import { BOARD_VERSION, mcpServerCardV1, MCP_TOOLS } from '../worker/mcp.js';
import { REGISTRY_SERVER_JSON } from '../worker/registry.js';
import { PREMIUM_VERSION } from '../worker/premium.js';
import { llmsTxt } from '../worker/lib.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const SITE_PAGES_SRC = fs.readFileSync(path.join(root, 'worker/site-pages.js'), 'utf8');
const ORIGIN = 'https://x.example';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures (the same shape v58.test.mjs uses) ──
const row = (slug, v = null, o = null, a = null, d = null, p = null, x = null, f = 0) => ({
  k: slug.replace(/[^a-z0-9]/g, ''), s: slug, v, o, a, d, p, x, f,
});
const VENUES = ['venice', 'openrouter', 'antseed', 'deepinfra', 'surplus'];
const readEntry = (day) => ({
  read_at: `${day}T05:00:00.000Z`, read_date: day, stale: false, carried: false, carried_from_day: null, last_fresh_day: day,
});
const meta = (day) => ({
  counts: { venice_text_priced: 5, openrouter_priced: 5, deepinfra_priced: 5, antseed_models: 5, surplus_markets: 10 },
  antseed: { sellers: 5, settled_24h_usd: 10 },
  surplus: { spot_ok: true, markets: 10 },
  venue_reads: Object.fromEntries(VENUES.map((v) => [v, readEntry(day)])),
});
const snap = (day, rows) => ({ day, fetched_at: `${day}T05:00:00.000Z`, rows, ...meta(day) });
const D1 = '2027-01-01';
const D2 = '2027-01-02';
const findingFor = (prev, cur, opts = {}) => dailyFinding([prev, cur], { origin: ORIGIN, generatedAt: '2027-01-02T09:00:00.000Z', ...opts });
const mapRow = (rows, slug, fn) => rows.map((r) => (r.s === slug ? fn(r) : r));

// The 01-02 live shape. Basket model deepseek-v4-1-flash-1214 (in POPULAR_BASKET, listed on 3+
// venues: Venice $0.10/$0.50 cheapest, OpenRouter $0.20/$1, Surplus $0.1112/$0.55); non-basket
// gemini-3-8-flash (Venice $1.875/$9.375, OpenRouter $1.65/$4.125, Surplus $1.50/$7.50).
const LIVE = [
  row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
  row('deepseek-v4-1-flash-1214', [0.1, 0.5], [0.2, 1], null, null, [0.1112, 0.55]),
  row('gemini-3-8-flash', [1.875, 9.375], [1.65, 4.125], null, null, [1.5, 7.5]),
];
// the 01-02 stored pair: Surplus cut deepseek's input 0.1112 -> 0.11 (-1.1%); OpenRouter doubled
// gemini-3-8-flash's output 4.125 -> 8.25 (+100%)
const LIVE_CUR = mapRow(
  mapRow(LIVE, 'deepseek-v4-1-flash-1214', (r) => ({ ...r, p: [0.11, 0.55] })),
  'gemini-3-8-flash',
  (r) => ({ ...r, o: [1.65, 8.25] }),
);

// ── 1. the 01-02 live case ──
await test('v59 the 01-02 live case: the non-basket +100% gemini-3-8-flash move beats the basket -1.1% deepseek cut — the pick is the biggest posted-list move', () => {
  const prev = snap(D1, LIVE);
  const cur = snap(D2, LIVE_CUR);
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, FINDING_PL_MOVE_PICK_KIND, `pick_kind ${f.pick_kind}`);
  assert.equal(f.pick_reason, FINDING_PL_MOVE_PICK_REASON);
  assert.equal(f.pick.slug, 'gemini-3-8-flash');
  assert.equal(f.pick_scope, 'outside_basket');
  assert.deepEqual(f.reasons, []);
  assert.equal(f.quiet_day, undefined, 'never a quiet day beside a real posted-list move');
  assert.equal(f.named_move.venue, 'openrouter');
  assert.equal(f.named_move.label, 'OpenRouter');
  assert.equal(f.named_move.field, 'output');
  assert.equal(f.named_move.from, 4.125);
  assert.equal(f.named_move.to, 8.25);
  assert.equal(f.named_move.pct, 100);
  assert.equal(f.named_move.direction, 'raised');
  assert.ok(/OpenRouter raised gemini-3-8-flash output from \$4\.13 to \$8\.25/.test(f.headline), f.headline);
  assert.ok(f.headline.length <= 280);
  assert.ok(!/No posted-list price moved/.test(f.headline), 'the finding is not a quiet-day headline');
  // the pool ranks both moves, biggest |pct| first — the basket cut is ranked second, not picked
  const pool = f.posted_list_move_pool;
  assert.equal(pool.models, 2);
  assert.equal(pool.basket_models, 1);
  assert.equal(pool.outside_basket_models, 1);
  assert.equal(pool.top[0].slug, 'gemini-3-8-flash');
  assert.equal(pool.top[0].scope, 'outside_basket');
  assert.equal(pool.top[0].venue, 'openrouter');
  assert.equal(pool.top[0].pct, 100);
  assert.equal(pool.top[1].slug, 'deepseek-v4-1-flash-1214');
  assert.equal(pool.top[1].scope, 'basket');
  assert.equal(pool.top[1].venue, 'surplus');
  assert.equal(pool.top[1].field, 'input');
  assert.equal(pool.top[1].pct, -1.1);
  assert.equal(pool.top[1].direction, 'cut');
  assert.ok(/largest absolute % change/.test(pool.ranking));
  assert.ok(/USD per 1M delta/.test(pool.ranking));
  assert.ok(/model slug/.test(pool.ranking));
  assert.ok(/not a factor/.test(pool.ranking));
  // the brief names the same model as its biggest move and its named_finding is the same pick
  const b = dailyBrief({ cur, prev, finding: f, origin: ORIGIN });
  assert.equal(b.biggest.slug, 'gemini-3-8-flash');
  assert.equal(b.biggest.source, 'openrouter');
  assert.equal(b.biggest.field, 'output');
  assert.equal(b.named_finding.pick.slug, 'gemini-3-8-flash');
  assert.equal(b.named_finding.pick_kind, f.pick_kind);
  assert.deepEqual(b.named_finding.named_move, f.named_move);
  // rows_compared is unchanged
  assert.equal(f.rows_compared, 3);
  assert.equal(f.change_counts.basket_models_with_posted_list_move, 1);
  assert.equal(f.change_counts.outside_basket_models_with_posted_list_move, 1);
});

// ── 2. pct ties: |USD delta| first, then the model slug ──
await test('v59 pct tie: equal |%| moves are broken by the largest |USD delta|, then by model slug (A to Z)', () => {
  const prev = snap(D1, LIVE);
  // both +100% output doublings: gpt-4o-mini 8 -> 16 (+8.00 USD delta) vs gemini 4.125 -> 8.25 (+4.125)
  const cur = snap(D2, mapRow(LIVE_CUR, 'gpt-4o-mini', (r) => ({ ...r, o: [2, 16] })));
  // gpt-4o-mini output 8 -> 16 is +8.00 USD delta; gemini 4.125 -> 8.25 is +4.125 USD delta; both +100%
  const f = findingFor(prev, cur);
  assert.equal(f.pick.slug, 'gpt-4o-mini', 'equal |pct|: the larger |USD delta| (+8.00 vs +4.125) wins');
  assert.equal(f.named_move.from, 8);
  assert.equal(f.named_move.to, 16);
  assert.equal(f.posted_list_move_pool.top[0].pct, 100);
  assert.equal(f.posted_list_move_pool.top[1].pct, 100);
  assert.ok(f.posted_list_move_pool.top[0].delta > f.posted_list_move_pool.top[1].delta);
  // gpt-4o-mini +12.5% vs gemini +100%: not a tie, gemini wins on pct
  const cur2b = mapRow(LIVE_CUR, 'gpt-4o-mini', (r) => ({ ...r, o: [2, 9] }));
  const f2 = findingFor(prev, snap(D2, cur2b));
  assert.equal(f2.pick.slug, 'gemini-3-8-flash');
  // a non-basket move with the bigger delta wins a pct tie even against a basket model:
  // big-model output 50 -> 100 (+100%, +50.00 USD) vs gpt-4o-mini output 8 -> 16 (+100%, +8.00)
  const deltaRows = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
    row('big-model', [5, 50], [5, 50], null, null, [5, 50]),
  ];
  const deltaCur = [
    row('gpt-4o-mini', [2, 8], [2, 16], null, [2, 8], [2, 8]),
    row('big-model', [5, 50], [5, 100], null, null, [5, 50]),
  ];
  const fdelta = findingFor(snap(D1, deltaRows), snap(D2, deltaCur));
  assert.equal(fdelta.pick.slug, 'big-model', 'equal |pct|: the bigger |USD delta| wins, basket or not');
  assert.equal(fdelta.pick_scope, 'outside_basket');
  assert.equal(fdelta.posted_list_move_pool.top[0].delta, 50);
  assert.equal(fdelta.posted_list_move_pool.top[1].delta, 8);
  // exact tie in BOTH |pct| and |USD delta|: the slug (A to Z) decides
  const tieRows = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]), // the basket row (unchanged)
    row('zeta-model', [1, 4], [2, 8], null, null, [2, 8]),
    row('alpha-model', [1, 4], [2, 8], null, null, [2, 8]),
  ];
  const tieCur = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
    row('zeta-model', [1, 4], [2, 16], null, null, [2, 8]), // +100%, +8.00
    row('alpha-model', [1, 4], [2, 16], null, null, [2, 8]), // +100%, +8.00
  ];
  const ft = findingFor(snap(D1, tieRows), snap(D2, tieCur));
  assert.equal(ft.pick.slug, 'alpha-model', 'exact tie: slug A to Z');
  assert.equal(ft.posted_list_move_pool.top[0].slug, 'alpha-model');
  assert.equal(ft.posted_list_move_pool.top[1].slug, 'zeta-model');
  // the comparator directly: |pct|, then |delta|, then slug
  const mk = (slug, from, to, order = 0) => ({
    slug, order,
    change: { cheapest_posted_list_change_kind: 'unchanged', moved_venues: [{ venue: 'openrouter', label: 'OpenRouter', input: null, output: { from, to, pct: Math.round((to / from - 1) * 1000) / 10, direction: to > from ? 'raised' : 'cut' } }] },
  });
  const A = mk('a-model', 1, 2); // +100%, +1
  const B = mk('b-model', 1, 3); // +200%, +2
  const C = mk('c-model', 1, 3); // +200%, +2 (tie with B on pct and delta)
  const D = mk('d-model', 1, 2.5); // +150%, +1.5
  assert.deepEqual([A, B, C, D].sort(comparePostedListMoveCandidates).map((c) => c.slug), ['b-model', 'c-model', 'd-model', 'a-model']);
  assert.equal(postedListMoveRank(A).pct, 100);
  assert.equal(postedListMoveRank(A).delta, 1);
});

// ── 3. direction is not a factor ──
await test('v59 direction is not a factor: a bigger cut beats a smaller raise, and a bigger raise beats a smaller cut', () => {
  const prev = snap(D1, LIVE);
  // a cut: gpt-4o-mini output 8 -> 4 (-50%, -4.00) vs gemini output 4.125 -> 4.5375 (+10%)
  const cutCur = mapRow(LIVE, 'gpt-4o-mini', (r) => ({ ...r, o: [2, 4] }));
  const cutCur2 = mapRow(cutCur, 'gemini-3-8-flash', (r) => ({ ...r, o: [1.65, 4.5375] }));
  const fc = findingFor(prev, snap(D2, cutCur2));
  assert.equal(fc.pick.slug, 'gpt-4o-mini', 'a -50% cut beats a +10% raise: |pct| only');
  assert.equal(fc.named_move.direction, 'cut');
  assert.equal(fc.named_move.pct, -50);
  // the raise wins when it is the bigger move: gemini +100% vs gpt-4o-mini -12.5%
  const raiseCur = mapRow(LIVE, 'gpt-4o-mini', (r) => ({ ...r, o: [2, 7] }));
  const raiseCur2 = mapRow(raiseCur, 'gemini-3-8-flash', (r) => ({ ...r, o: [1.65, 8.25] }));
  const fr = findingFor(prev, snap(D2, raiseCur2));
  assert.equal(fr.pick.slug, 'gemini-3-8-flash');
  assert.equal(fr.named_move.direction, 'raised');
  // same |pct|, one cut one raise: the |USD delta| decides (the raise, 2 -> 4, delta 2.00)
  const dirRows = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]), // the basket row (unchanged)
    row('cut-model', [1, 4], [2, 4], null, null, [2, 4]),
    row('raise-model', [1, 4], [2, 4], null, null, [2, 4]),
  ];
  const dirCur = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
    row('cut-model', [1, 4], [1, 4], null, null, [2, 4]), // -50% on OpenRouter input 2 -> 1, delta 1
    row('raise-model', [1, 4], [4, 4], null, null, [2, 4]), // +100% on OpenRouter input 2 -> 4, delta 2
  ];
  const fd = findingFor(snap(D1, dirRows), snap(D2, dirCur));
  assert.equal(fd.pick.slug, 'raise-model');
  // equal |pct| and equal |delta|, one cut and one raise: the slug decides, not the direction
  const eqCur = [
    row('gpt-4o-mini', [2, 8], [2, 8], null, [2, 8], [2, 8]),
    row('cut-model', [1, 4], [1, 4], null, null, [2, 4]), // -50%, delta 1
    row('raise-model', [1, 4], [3, 4], null, null, [2, 4]), // +50%, delta 1
  ];
  const fe = findingFor(snap(D1, dirRows), snap(D2, eqCur));
  assert.equal(fe.pick.slug, 'cut-model', 'cut-model sorts before raise-model: direction never breaks a tie');
});

// ── 4. both-days rule + power-of-ten guard on non-basket models ──
await test('v59 the both-days rule and the power-of-ten guard still apply to non-basket models', () => {
  const prev = snap(D1, LIVE);
  // gemini moved 10^k on BOTH sides (input 1.65 -> 16.5, output 4.125 -> 41.25): guard-skipped
  const pow = snap(D2, mapRow(mapRow(LIVE, 'gemini-3-8-flash', (r) => ({ ...r, o: [16.5, 41.25] })), 'deepseek-v4-1-flash-1214', (r) => ({ ...r, p: [0.11, 0.55] })));
  const fp = findingFor(prev, pow);
  assert.notEqual(fp.pick.slug, 'gemini-3-8-flash', 'a guarded suspect is never the pick');
  assert.equal(fp.pick.slug, 'deepseek-v4-1-flash-1214', 'the next-biggest posted-list move is picked instead');
  assert.equal(fp.change_counts.outside_basket_skipped_by_power_of_10_guard, 1);
  assert.equal(fp.posted_list_move_pool.models, 1);
  // a model listed on one stored day only is never a move and never enters the pool
  const added = snap(D2, [...LIVE_CUR, row('brand-new-model', [1, 2], [1, 2])]);
  const fa = findingFor(prev, added);
  assert.equal(fa.posted_list_move_pool.top.some((t) => t.slug === 'brand-new-model'), false);
  assert.equal(fa.posted_list_move_pool.models, 2);
  // an AntSeed ask move and a Surplus spot move are still never posted-list moves
  const askPrev = snap(D1, mapRow(LIVE, 'gemini-3-8-flash', (r) => ({ ...r, a: [1, 2], x: [1, 2] })));
  const askCur = snap(D2, mapRow(LIVE, 'gemini-3-8-flash', (r) => ({ ...r, a: [0.1, 2], x: [0.1, 2] })));
  const fq = findingFor(askPrev, askCur);
  assert.equal(fq.pick_kind, FINDING_QUIET_DAY_KIND, 'no posted-list price moved: quiet day');
  assert.equal(fq.posted_list_move_pool.models, 0);
});

// ── 5. quiet-day fallback still fires ──
await test('v59 a truly quiet day (no posted-list price moved anywhere) still names the v56 widest-spread gap and reports an empty pool', () => {
  const prev = snap(D1, LIVE);
  const cur = snap(D2, LIVE);
  const f = findingFor(prev, cur);
  assert.equal(f.pick_kind, FINDING_QUIET_DAY_KIND);
  assert.equal(f.pick_reason, 'no_price_moved_widest_gap');
  assert.equal(f.change, null);
  assert.equal(f.named_move, undefined);
  assert.equal(f.pick_scope, undefined);
  assert.ok(f.reasons.includes('quiet_day_fallback'));
  assert.equal(f.posted_list_move_pool.models, 0);
  assert.equal(f.posted_list_move_pool.basket_models, 0);
  assert.equal(f.posted_list_move_pool.outside_basket_models, 0);
  assert.deepEqual(f.posted_list_move_pool.top, []);
  assert.ok(/No posted-list price moved today\. Widest gap:/.test(f.headline), f.headline);
  // no earlier stored day: null never 0, the pool is empty, nothing is picked
  const alone = dailyFinding([snap(D2, LIVE)], { origin: ORIGIN });
  assert.equal(alone.pick, null);
  assert.equal(alone.posted_list_move_pool.models, 0);
  assert.deepEqual(alone.reasons, ['no_earlier_stored_day']);
});

// ── 6. worker routes: /api/finding == /api/daily-brief named_finding ──
let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?v59=${++seq}`)).default;
const call = async (worker, env, p) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + p), env, { waitUntil: (x) => { waits.push(x); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html/svg/png */ }
  await Promise.all(waits);
  return { res, text, body };
};
const seedPair = (prev, cur) => {
  const db = fakeD1();
  db.rows.set(prev.day, { day: prev.day, json: JSON.stringify(prev), created_at: `${prev.day}T05:00:00.000Z` });
  db.rows.set(cur.day, { day: cur.day, json: JSON.stringify(cur), created_at: `${cur.day}T05:00:00.000Z` });
  return db;
};

await test('v59 worker: /api/finding and /api/daily-brief name the same biggest move (gemini-3-8-flash), the brief reuses the pick, and the finding card titles it', async () => {
  stubFetch();
  const worker = await freshWorker();
  const prev = snap(D1, LIVE);
  const cur = snap(D2, LIVE_CUR);
  const env = { DB: seedPair(prev, cur) };
  const find = await call(worker, env, '/api/finding');
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(find.res.status, 200);
  assert.equal(brief.res.status, 200);
  const f = find.body;
  const b = brief.body;
  assert.equal(f.pick_kind, 'posted_list_venue_price_move');
  assert.equal(f.pick.slug, 'gemini-3-8-flash');
  assert.equal(f.pick_scope, 'outside_basket');
  assert.equal(f.named_move.venue, 'openrouter');
  assert.equal(f.named_move.field, 'output');
  assert.equal(f.posted_list_move_pool.top[0].slug, 'gemini-3-8-flash');
  assert.equal(b.biggest.slug, 'gemini-3-8-flash', 'the brief\'s biggest move is the finding\'s pick');
  assert.equal(b.biggest.source, 'openrouter');
  assert.equal(b.biggest.field, 'output');
  assert.equal(b.named_finding.pick_kind, f.pick_kind);
  assert.equal(b.named_finding.pick.slug, f.pick.slug);
  assert.equal(b.named_finding.pick.slug, b.biggest.slug);
  assert.deepEqual(b.named_finding.named_move, f.named_move);
  assert.equal(b.quiet_day.used, false);
  assert.equal(/No posted-list price moved/.test(b.headline), false);
  const page = await call(worker, env, '/finding');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('gemini-3-8-flash'), 'the finding page names the picked model');
  assert.ok(page.text.includes('OpenRouter'), 'the finding page names the venue that moved');
  const svg = await call(worker, env, '/card/finding.svg');
  assert.equal(svg.res.status, 200);
  assert.ok(svg.text.includes('gemini-3-8-flash'), 'the finding card titles the picked model');
  assert.ok(!/undefined|NaN/.test(svg.text));
});

// ── 7. docs + version wiring ──
await test('v59 wiring: version 60.0.0 everywhere; pick rule and docs name the all-models posted-list move pool; npm test runs this file after v58', () => {
  assert.equal(PKG.version, '60.0.0');
  assert.equal(BOARD_VERSION, '60.0.0');
  assert.equal(PREMIUM_VERSION, '60.0.0');
  assert.equal(mcpServerCardV1(ORIGIN).version, '60.0.0');
  assert.equal(REGISTRY_SERVER_JSON.version, '60.0.0');
  assert.ok(PKG.description.startsWith('v60'));
  assert.ok(/posted_list_move_pool/.test(PKG.description));
  // the rules in words
  assert.equal(FINDING_PICK_RULE.rank.length, 4);
  assert.ok(/absolute % change first/i.test(FINDING_PICK_RULE.rank[0]));
  assert.ok(/USD per 1M delta/i.test(FINDING_PICK_RULE.rank[0]));
  assert.ok(/model slug/i.test(FINDING_PICK_RULE.rank[0]));
  assert.ok(/not a factor/i.test(FINDING_PICK_RULE.rank[0]));
  assert.ok(/ALL models/i.test(FINDING_PICK_RULE.pick));
  assert.ok(/posted_list_move_pool/.test(FINDING_PL_MOVE_RANK_RULE));
  const llms = llmsTxt(ORIGIN);
  assert.ok(/v59/.test(llms), 'llms.txt marks v59');
  assert.ok(/posted_list_move_pool/.test(llms), 'llms.txt names posted_list_move_pool');
  assert.ok(/posted_list_move_pool/.test(SITE_PAGES_SRC), '/api-docs names posted_list_move_pool');
  assert.ok(/v59/.test(SITE_PAGES_SRC), '/api-docs marks v59');
  const mcpDesc = MCP_TOOLS.find((t) => t.name === 'daily_finding').description;
  assert.ok(/v59/.test(mcpDesc) && /posted_list_move_pool/.test(mcpDesc), 'the MCP daily_finding note names v59 and the pool');
  assert.ok(/node test\/v58\.test\.mjs && node test\/v59\.test\.mjs/.test(PKG.scripts.test), 'v59 runs right after v58');
});

console.log(`\nv59: ${passed} passed${failed ? `, ${failed} failed` : ''}`);
if (failed) process.exitCode = 1;
