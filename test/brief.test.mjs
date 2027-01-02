// node test/brief.test.mjs — v15: the self-writing daily brief (GET /api/daily-brief, /card/brief.*).
//
// Pure unit tests for the direction logic and the headline/text builder, then worker tests for the
// route (two stored days, a single stored day, an unreadable D1, ?fresh=1, the cache), the brief
// card (SVG + PNG, honest "no data yet") and the docs/404 list. The rule the whole file exists to
// hold: every direction word comes from the old -> new pair printed beside it, and a test asserts
// they match, so a post built from the brief can never say "doubled" for a price that halved.

import assert from 'node:assert/strict';

import {
  moveDirection, briefChanges, briefSpotChanges, briefSpotMoves, dailyBrief, briefHeadline, briefText, fmtPrice, snapshotPairs,
  briefNamedFinding, quietDayBriefLine, BRIEF_QUIET_TEXT_MAX, BRIEF_SPOT_MOVES_NOTE,
  checkTextAgainstBrief, snapshotGaps, briefGaps, moveWord,
  diffCoverage, suppressGaps, coverageLabel, coverageGapReason, coverageHeadline, coverageText,
  coverageGates, gateAggregate, presentBothDays, namedModels, coverageBit,
  COVERAGE_RULE, COVERAGE_NAMING_RULE, COVERAGE_THRESHOLD,
  BRIEF_TEXT_MAX, BRIEF_BOARD_URL, BRIEF_CACHE_SECONDS, BRIEF_TOP_MOVERS,
} from '../worker/brief.js';
import { CARD_NAMES, cardDrawList, statCardSvg, statCardPng, resolveCardName } from '../worker/cards.js';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// ── fixtures: two stored snapshots in the compact shape makeSnapshot writes ──
// FILLER: 36 unchanged models on both days, so the pair is a normal (high-coverage) day:
// 39 of 40 matched = 97.5%, alarm false. The coverage alarm's own cases are tested separately below.
const FILLER = Array.from({ length: 36 }, (_, i) => ({ k: `filler${i}`, s: `filler-${i}`, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 }));
const PREV = {
  day: '2026-12-28',
  fetched_at: '2026-12-28T05:00:00.000Z',
  rows: [
    { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [0.45, 25], o: [4, 20], a: null, x: [0.004, 0.02], f: 0 },
    { k: 'glm53', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.25, 0.6], x: null, f: 0 },
    { k: 'samemodel', s: 'same-model', v: [1, 2], o: [1, 2], a: null, x: null, f: 0 },
    { k: 'goneModel', s: 'old-model', v: [1, 2], o: null, a: null, x: null, f: 0 },
    ...FILLER,
  ],
};
const CUR = {
  day: '2026-12-29',
  fetched_at: '2026-12-29T05:00:00.000Z',
  rows: [
    { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [0.225, 25], o: [4, 20], a: null, x: [0.002, 0.02], f: 0 },
    { k: 'glm53', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.5, 0.6], x: null, f: 0 },
    { k: 'samemodel', s: 'same-model', v: [1, 2], o: [1, 2], a: null, x: null, f: 0 },
    { k: 'newmodel', s: 'new-model', v: [2, 3], o: null, a: null, x: null, f: 0 },
    ...FILLER,
  ],
};

// ── direction logic ──
await test('moveDirection: 0.45 -> 0.225 is a cut and halved, never raised; 0.225 -> 0.45 is raised and doubled', () => {
  const down = moveDirection(0.45, 0.225);
  assert.equal(down.word, 'cut', 'a lower price is a cut');
  assert.equal(down.direction, 'halved', 'at most half the old price is halved');
  assert.equal(down.halved, true);
  assert.equal(down.doubled, false);
  assert.equal(down.from, 0.45);
  assert.equal(down.to, 0.225);
  assert.equal(down.pct, -50);
  assert.notEqual(down.word, 'raised', 'a price that fell is never raised');
  assert.notEqual(down.direction, 'doubled');

  const up = moveDirection(0.225, 0.45);
  assert.equal(up.word, 'raised');
  assert.equal(up.direction, 'doubled', 'at least twice the old price is doubled');
  assert.equal(up.doubled, true);
  assert.equal(up.halved, false);
  assert.equal(up.pct, 100);
  assert.notEqual(up.word, 'cut', 'a price that rose is never cut');
});

await test('moveDirection: the boundaries — exactly half is halved, exactly double is doubled, a small move is neither', () => {
  const half = moveDirection(1, 0.5);
  assert.equal(half.direction, 'halved');
  assert.equal(half.word, 'cut');
  const double = moveDirection(1, 2);
  assert.equal(double.direction, 'doubled');
  assert.equal(double.word, 'raised');
  // a cut that is not half: 1 -> 0.75 is a cut, not halved
  const smallCut = moveDirection(1, 0.75);
  assert.equal(smallCut.word, 'cut');
  assert.equal(smallCut.direction, 'cut');
  assert.equal(smallCut.halved, false);
  // a rise that is not double: 1 -> 1.5 is raised, not doubled
  const smallRise = moveDirection(1, 1.5);
  assert.equal(smallRise.word, 'raised');
  assert.equal(smallRise.direction, 'raised');
  assert.equal(smallRise.doubled, false);
  // just past half: 1 -> 0.51 is a cut, not halved (the numbers do not say half)
  assert.equal(moveDirection(1, 0.51).halved, false);
  // just under double: 1 -> 1.99 is raised, not doubled
  assert.equal(moveDirection(1, 1.99).doubled, false);
});

await test('moveDirection: equal prices are not a change, and a missing side is skipped, never counted', () => {
  assert.equal(moveDirection(1, 1), null, 'equal prices: no move');
  assert.equal(moveDirection(0, 0), null);
  assert.equal(moveDirection(null, 1), null, 'a missing old price is not a move');
  assert.equal(moveDirection(1, null), null, 'a missing new price is not a move');
  assert.equal(moveDirection(undefined, undefined), null);
  assert.equal(moveDirection('', 1), null);
  assert.equal(moveDirection('abc', 1), null);
  assert.equal(moveDirection(NaN, 1), null);
  // a zero old price has no percentage, but it is still a move (0 -> 1 is raised)
  const fromZero = moveDirection(0, 1);
  assert.equal(fromZero.word, 'raised');
  assert.equal(fromZero.pct, null, 'a percentage off 0 is null, never Infinity');
  assert.equal(moveDirection(0, 0), null);
});

await test('briefChanges: counts only real moves; equal, missing and one-day-only models are skipped', () => {
  const { changes, skipped } = briefChanges(PREV, CUR);
  // v57: posted list prices only. gemini-4-carbon: venice input 0.45 -> 0.225 (halved);
  // glm-5-3: antseed input 0.25 -> 0.5 (doubled). The fixture's surplus row is the live SPOT ask
  // (snapshot key x), which is not a posted list price: it is reported apart by briefSpotChanges.
  // same-model: unchanged; old-model: removed; new-model: added; every other source pair is missing
  assert.equal(changes.length, 2, 'exactly two posted-list price moves');
  const vc = changes.find((c) => c.slug === 'gemini-4-carbon' && c.source === 'venice' && c.field === 'input');
  assert.ok(vc, 'venice carbon input is a change');
  assert.equal(vc.from, 0.45);
  assert.equal(vc.to, 0.225);
  assert.equal(vc.word, 'cut');
  assert.equal(vc.direction, 'halved');
  assert.equal(vc.dir, 'down');
  assert.equal(changes.some((c) => c.source === 'surplus'), false, 'v57: the surplus spot ask is never a posted-list change');
  const spot = briefSpotChanges(PREV, CUR);
  assert.equal(spot.changes.length, 1, 'the surplus spot move is reported apart');
  assert.ok(spot.changes[0].slug === 'gemini-4-carbon' && spot.changes[0].spot === true, 'a surplus spot move is flagged spot');
  const ag = changes.find((c) => c.source === 'antseed' && c.slug === 'glm-5-3');
  assert.equal(ag.word, 'raised');
  assert.equal(ag.direction, 'doubled');
  assert.equal(ag.dir, 'up');
  // same-model contributes nothing; old-model and new-model are not price moves
  assert.equal(changes.some((c) => c.slug === 'same-model'), false, 'equal prices are not a change');
  assert.equal(changes.some((c) => c.slug === 'old-model' || c.slug === 'new-model'), false, 'a model on one day only is not a price change');
  assert.ok(skipped > 0, 'missing source pairs were skipped, not counted as moves');
  // a source missing on one side never contributes, even when the other side moved
  const only = briefChanges(
    { day: 'a', rows: [{ k: 'x', s: 'x', v: [1, 2], o: null, a: null, x: null }] },
    { day: 'b', rows: [{ k: 'x', s: 'x', v: [1, 2], o: [3, 4], a: [1, 1], x: null }] },
  );
  assert.equal(only.changes.length, 0, 'a source with no price on both days is skipped, never counted');
  assert.ok(only.skipped >= 3, 'the absent sources were skipped, not counted as moves');
  // a null input on one side of a pair skips only that field
  const half = briefChanges(
    { day: 'a', rows: [{ k: 'x', s: 'x', v: [1, 2], o: null, a: null, x: null }] },
    { day: 'b', rows: [{ k: 'x', s: 'x', v: [1, 4], o: null, a: null, x: null }] },
  );
  assert.equal(half.changes.length, 1);
  assert.equal(half.changes[0].field, 'output');
  assert.equal(half.changes[0].word, 'raised');
  // no prev or no cur: nothing at all, never a crash
  assert.deepEqual(briefChanges(null, CUR), { changes: [], skipped: 0 });
  assert.deepEqual(briefChanges(PREV, null), { changes: [], skipped: 0 });
});

await test('snapshotPairs reads [input, output] pairs and treats a missing or short array as absent', () => {
  const p = snapshotPairs({ v: [1, 2], o: [null, 2], a: null, x: [0.5] });
  assert.deepEqual(p.venice, { input: 1, output: 2 });
  assert.equal(p.openrouter, null, 'a pair with a null side is absent');
  assert.equal(p.antseed, null);
  assert.equal(p.surplus, null, 'a one-element pair is absent');
  assert.equal(snapshotPairs(null).venice, null);
});

await test('fmtPrice: short plain prices, never a trailing zero or a rounded-away small price', () => {
  assert.equal(fmtPrice(0.45), '0.45');
  assert.equal(fmtPrice(0.225), '0.225');
  assert.equal(fmtPrice(5), '5.00');
  assert.equal(fmtPrice(2), '2.00');
  assert.equal(fmtPrice(0.5), '0.50');
  assert.equal(fmtPrice(0.0004), '0.0004');
  assert.equal(fmtPrice(1.75), '1.75');
  assert.equal(fmtPrice(0), '0');
  assert.equal(fmtPrice(null), null);
});

// ── the brief: headline, counts, text ──
await test('dailyBrief: counts, by_venue, the biggest move with its old/new pair, and diff_checked', () => {
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.equal(b.unavailable, undefined, 'a comparable pair is a brief, not unavailable');
  assert.equal(b.day, '2026-12-29');
  assert.equal(b.prev_day, '2026-12-28');
  assert.deepEqual(b.counts, { changes: 2, models: 2, cut: 1, raised: 1, halved: 1, doubled: 1 }, 'v57: posted-list changes only (the surplus spot move is not counted)');
  assert.deepEqual(b.by_venue, { venice: 1, openrouter: 0, antseed: 1, deepinfra: 0, surplus: 0 });
  assert.deepEqual({ changes: b.spot_moves.changes, models: b.spot_moves.models, note: b.spot_moves.note }, { changes: 1, models: 1, note: BRIEF_SPOT_MOVES_NOTE }, 'the spot move is reported apart in spot_moves');
  assert.deepEqual(b.compared_sources, ['venice', 'openrouter', 'antseed'], 'only the posted-list sources stored on both days (no deepinfra, and the fixture surplus row is a spot ask, not a posted list price)');
  assert.equal(b.diff_checked, true, 'the direction words were derived from the pairs carried here');
  // the biggest move is the largest |USD per 1M| change: antseed glm 0.25 -> 0.50 (+0.25)
  assert.ok(b.biggest, 'a biggest move');
  assert.equal(b.biggest.slug, 'glm-5-3');
  assert.equal(b.biggest.source, 'antseed');
  assert.equal(b.biggest.field, 'input');
  assert.equal(b.biggest.from, 0.25);
  assert.equal(b.biggest.to, 0.5);
  assert.equal(b.biggest.word, 'raised');
  assert.equal(b.biggest.direction, 'doubled');
  assert.equal(b.biggest.doubled, true);
  assert.equal(b.biggest.halved, false);
  // every direction word is backed by an old -> new pair in directions_from, and the pair agrees
  assert.equal(b.directions_from.length, 2);
  for (const d of b.directions_from) {
    const redo = moveDirection(d.from, d.to);
    assert.equal(d.word, redo.word, `${d.slug} ${d.source} ${d.field} word matches its pair`);
    assert.equal(d.direction, redo.direction, `${d.slug} ${d.source} ${d.field} direction matches its pair`);
  }
  assert.ok(b.note.includes('stored snapshots'));
});

await test('dailyBrief: the direction words in the headline and text match the stored diff (old 0.45 -> 0.225 never says raised)', () => {
  // the 12-29 case: Venice halved a batch of prices. A single biggest move of 0.45 -> 0.225.
  const prev = { day: '2026-12-28', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.45, 25], o: null, a: null, x: null }] };
  const cur = { day: '2026-12-29', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: null, a: null, x: null }] };
  const b = dailyBrief({ cur, prev });
  assert.equal(b.biggest.from, 0.45);
  assert.equal(b.biggest.to, 0.225);
  assert.equal(b.biggest.word, 'cut');
  assert.equal(b.biggest.direction, 'halved');
  for (const field of ['headline', 'text']) {
    const s = b[field];
    assert.ok(/cut|halved/.test(s), `${field} says cut or halved: ${s}`);
    assert.equal(/\braised\b|\bdoubled\b/.test(s), false, `${field} never says raised or doubled for a price that fell: ${s}`);
    assert.ok(s.includes('0.45') && s.includes('0.225'), `${field} prints both numbers: ${s}`);
  }
  assert.ok(b.headline.includes('Venice'), 'the headline names the venue');
  assert.ok(b.headline.includes('gemini-4-carbon'), 'and the model');
  assert.ok(b.headline.includes('3') || b.headline.includes('1 price change'), 'and the count');
  // and the reverse case says raised/doubled, never cut/halved
  const up = dailyBrief({ cur: prev, prev: cur });
  assert.equal(up.biggest.word, 'raised');
  assert.equal(up.biggest.direction, 'doubled');
  for (const field of ['headline', 'text']) {
    assert.ok(/raised|doubled/.test(up[field]), `${field} says raised or doubled`);
    assert.equal(/\bcut\b|\bhalved\b/.test(up[field]), false, `${field} never says cut or halved for a price that rose`);
  }
});

await test('dailyBrief text: at most 250 characters, carries the board link, and its numbers match the diff', () => {
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.ok(b.text.length <= BRIEF_TEXT_MAX, `${b.text.length} <= ${BRIEF_TEXT_MAX}`);
  assert.equal(b.text_chars, b.text.length);
  assert.ok(b.text.includes(BRIEF_BOARD_URL), 'carries the board link');
  assert.ok(b.text.includes('https://app-runway.automato.workers.dev'));
  assert.ok(b.text.includes('2 price changes across 2 models'), 'the counts are the diff counts');
  assert.ok(b.text.includes('0.25') && b.text.includes('0.50'), 'the biggest move old and new price are in the text');
  assert.ok(b.text.includes('doubled') || b.text.includes('raised'));
  assert.equal(/\bcut\b|\bhalved\b/.test(b.text), false, 'the biggest move rose, so the text never says cut');
  // a long model slug is still capped at 250 characters, with the numbers intact
  const longSlug = 'a-very-long-model-slug-that-keeps-going-and-going-for-a-while-v2-preview';
  const prev = { day: '2026-12-28', rows: [{ k: 'l', s: longSlug, v: [1, 2], o: null, a: null, x: null }] };
  const cur = { day: '2026-12-29', rows: [{ k: 'l', s: longSlug, v: [1.5, 2], o: null, a: null, x: null }] };
  const lb = dailyBrief({ cur, prev });
  assert.ok(lb.text.length <= BRIEF_TEXT_MAX, `long slug text ${lb.text.length} <= 250`);
  assert.ok(lb.text.includes(BRIEF_BOARD_URL), 'still carries the link');
  assert.ok(lb.text.includes('raised') || lb.text.includes('cut'), 'still carries a direction word the diff supports');
  assert.ok(!/NaN|undefined|Infinity/.test(lb.text), 'no NaN/undefined in the text');
  // a day with no changes at all: an honest line, still <= 250 and with the link
  const none = dailyBrief({ cur: { day: '2026-12-29', rows: [{ k: 's', s: 'same', v: [1, 2], o: null, a: null, x: null }] }, prev: { day: '2026-12-28', rows: [{ k: 's', s: 'same', v: [1, 2], o: null, a: null, x: null }] } });
  assert.equal(none.counts.changes, 0);
  assert.equal(none.biggest, null);
  assert.ok(none.text.length <= BRIEF_TEXT_MAX);
  assert.ok(none.text.includes(BRIEF_BOARD_URL));
  assert.ok(/no price changes/i.test(none.text), 'says no price changes, never invents a move');
  assert.ok(/no price changes/i.test(none.headline));
  assert.ok(!/\braised\b|\bdoubled\b|\bcut\b|\bhalved\b/.test(none.headline), 'no direction word when nothing moved');
});

await test('dailyBrief: top_movers lists the day biggest moves, each with the old -> new pair its word came from', () => {
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.equal(b.top_movers_n, b.top_movers.length);
  assert.equal(b.top_movers.length, 2, 'both posted-list moves, under the cap of five');
  assert.ok(b.top_movers.length <= BRIEF_TOP_MOVERS);
  // biggest |USD per 1M| first, and the top one is the same move as `biggest`
  assert.deepEqual(b.top_movers[0], b.biggest);
  assert.equal(b.top_movers[0].slug, 'glm-5-3');
  for (let i = 1; i < b.top_movers.length; i++) {
    assert.ok(Math.abs(b.top_movers[i - 1].delta) >= Math.abs(b.top_movers[i].delta), 'sorted by |USD change|');
  }
  // every word in the list is backed by the pair printed beside it
  for (const m of b.top_movers) {
    const redo = moveDirection(m.from, m.to);
    assert.equal(m.word, redo.word, `${m.slug} word matches its pair`);
    assert.equal(m.direction, redo.direction, `${m.slug} direction matches its pair`);
  }
  // a day with many moves is capped, and a day with none is an empty list, never null or a fake row
  const rows = (n) => ({ day: '2026-12-29', rows: Array.from({ length: n }, (_, i) => ({ k: `m${i}`, s: `m-${i}`, v: [i + 1, 2], o: null, a: null, x: null })) });
  const many = dailyBrief({ cur: rows(9), prev: { day: '2026-12-28', rows: Array.from({ length: 9 }, (_, i) => ({ k: `m${i}`, s: `m-${i}`, v: [i + 1, 2], o: null, a: null, x: null })).map((r) => ({ ...r, v: [r.v[0] / 2, 2] })) } });
  assert.equal(many.counts.changes, 9);
  assert.equal(many.top_movers.length, BRIEF_TOP_MOVERS, 'capped at five');
  const same = { day: '2026-12-28', rows: [{ k: 'a', s: 'a', v: [1, 2], o: null, a: null, x: null }] };
  const none = dailyBrief({ cur: { day: '2026-12-29', rows: [{ k: 'a', s: 'a', v: [1, 2], o: null, a: null, x: null }] }, prev: same });
  assert.deepEqual(none.top_movers, []);
  assert.equal(none.top_movers_n, 0);
  assert.equal(none.biggest, null);
});

await test('snapshotGaps: a gap needs two priced sources stored; a free offer, a free row and a missing source never make one', () => {
  // gemini: three sources stored -> a gap; glm: three stored -> a gap; one-source model -> no gap
  // (v57: the surplus entry is the POSTED list price, snapshot key p — a spot ask (x) is not a price)
  const snap = { day: '2026-12-29', rows: [
    { k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: [4, 20], a: null, p: [0.002, 0.02], f: 0 },
    { k: 'l', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.5, 0.6], x: null, f: 0 },
    { k: 'one', s: 'one-source', v: [1, 2], o: null, a: null, x: null, f: 0 },
    { k: 'free', s: 'free-row', v: [0, 0], o: [0, 0], a: null, x: null, f: 1 },
    { k: 'zero', s: 'zero-offer', v: [0, 0], o: [2, 4], a: null, x: null, f: 0 },
  ] };
  const g = snapshotGaps(snap);
  assert.equal(g.unavailable, undefined);
  assert.equal(g.compared, 2, 'only the rows with at least two priced sources are compared (the $0 source leaves one)');
  assert.equal(g.models_with_gap, 2, 'only the two models with at least two priced sources');
  assert.equal(g.gaps.some((x) => x.slug === 'one-source'), false, 'one price is not a gap');
  assert.equal(g.gaps.some((x) => x.slug === 'free-row'), false, 'a free row never makes a gap');
  // the zero offer row: venice $0 is free, so only openrouter is priced -> no gap at all
  assert.equal(g.gaps.some((x) => x.slug === 'zero-offer'), false, 'a $0 source is a free offer, not a price');
  // the widest gap first, and each gap is a % of the priciest blend
  const top = g.gaps[0];
  assert.equal(top.slug, 'gemini-4-carbon');
  assert.ok(top.gap_pct > 0 && top.gap_pct <= 100);
  assert.ok(top.cheapest.blend < top.priciest.blend);
  assert.equal(top.cheapest.source, 'surplus');
  assert.equal(top.priciest.source, 'openrouter');
  // blended USD per 1M: 0.75 x input + 0.25 x output
  assert.equal(top.priciest.blend, 0.75 * 4 + 0.25 * 20, 'openrouter blend 4 / 20');
  assert.equal(top.gap_pct, Math.round(((8 - 0.0065) / 8) * 1000) / 10, 'gap % of the priciest blend');
  assert.ok(g.median_gap_pct !== null && Number.isFinite(g.median_gap_pct));
  // a snapshot with no rows at all is unavailable, never a day of zero gaps
  const empty = snapshotGaps({ day: '2026-12-29', rows: [] });
  assert.equal(empty.unavailable, true);
  assert.equal(empty.models_with_gap, undefined, 'no count at all, never a 0');
  assert.equal(snapshotGaps(null).unavailable, true);
});

await test('briefGaps: the day gap count against the previous stored day, with a delta and never a fake 0', () => {
  const cur = { day: '2026-12-29', rows: [
    { k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: [4, 20], a: null, p: [0.002, 0.02], f: 0 },
    { k: 'l', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.5, 0.6], x: null, f: 0 },
  ] };
  const prev = { day: '2026-12-28', rows: [
    { k: 'g', s: 'gemini-4-carbon', v: [0.45, 25], o: [4, 20], a: null, p: [0.004, 0.02], f: 0 },
    { k: 'l', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.25, 0.6], x: null, f: 0 },
  ] };
  const g = briefGaps(cur, prev);
  assert.equal(g.models_with_gap, 2);
  assert.equal(g.prev_models_with_gap, 2);
  assert.equal(g.delta, 0, 'same count on both days');
  assert.ok(Number.isFinite(g.median_gap_pct) && Number.isFinite(g.prev_median_gap_pct));
  assert.equal(g.median_delta_pts, Math.round((g.median_gap_pct - g.prev_median_gap_pct) * 10) / 10);
  assert.equal(g.widest.slug, 'gemini-4-carbon');
  assert.ok(g.note.includes('$0'));
  // the previous day has no rows: the count is null (not 0) and there is no delta
  const noPrev = briefGaps(cur, { day: '2026-12-28', rows: [] });
  assert.equal(noPrev.models_with_gap, 2);
  assert.equal(noPrev.prev_models_with_gap, null, 'a snapshot with no rows is null, never 0');
  assert.equal(noPrev.delta, null);
  assert.equal(noPrev.median_delta_pts, null);
  // neither day has rows: unavailable, and no counts at all
  const neither = briefGaps({ day: 'a', rows: [] }, { day: 'b', rows: [] });
  assert.equal(neither.unavailable, true);
  assert.equal(neither.models_with_gap, null);
  // a day where a model dropped to one source: the gap count falls, and the delta says so
  const fewer = briefGaps({ day: '2026-12-29', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: null, a: null, x: null, f: 0 }] }, prev);
  assert.equal(fewer.models_with_gap, 0, 'a real 0: rows were read and none had two priced sources');
  assert.equal(fewer.delta, -2);
});

await test('dailyBrief: the payload carries the gap count and top movers from the two stored snapshots only', () => {
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.ok(b.gaps, 'a gaps block');
  assert.equal(b.gaps.unavailable, undefined);
  assert.ok(Number.isInteger(b.gaps.models_with_gap), 'the day gap count is a whole number');
  assert.ok(b.gaps.models_with_gap >= 0);
  assert.ok(b.top_movers.length >= 1);
  // the gap count is the same number snapshotGaps reads off today's stored snapshot
  assert.equal(b.gaps.models_with_gap, snapshotGaps(CUR).models_with_gap);
  assert.equal(b.gaps.median_gap_pct, snapshotGaps(CUR).median_gap_pct);
  // no earlier stored day: unavailable, so no gaps and no movers either (never a brief of zeros)
  const first = dailyBrief({ cur: CUR, prev: null });
  assert.equal(first.unavailable, true);
  assert.equal(first.gaps, undefined);
  assert.equal(first.top_movers, undefined);
});

await test('dailyBrief: no earlier stored day is unavailable, never a brief of zeros', () => {
  const first = dailyBrief({ cur: CUR, prev: null });
  assert.equal(first.unavailable, true);
  assert.equal(first.day, '2026-12-29');
  assert.equal(first.prev_day, null);
  assert.ok(/first stored day/.test(first.reason));
  assert.equal(first.text, undefined, 'no ready-to-post text when there is nothing to compare');
  const none = dailyBrief({});
  assert.equal(none.unavailable, true);
  assert.ok(none.reason);
});

await test('briefHeadline and briefText: never a direction word the numbers do not support, and the counts line is the fallback', () => {
  const summary = { day: '2026-12-29', prev_day: '2026-12-28', changes: 5, models: 3 };
  const big = { slug: 'x', source: 'venice', field: 'input', from: 2, to: 1, pct: -50, word: 'cut', halved: true, doubled: false };
  const h = briefHeadline(summary, big);
  assert.ok(h.includes('halved') && h.includes('2.00 -> 1.00'), h);
  assert.equal(/\braised\b|\bdoubled\b/.test(h), false);
  const h2 = briefHeadline(summary, { ...big, from: 1, to: 1.2, pct: 20, word: 'raised', halved: false, doubled: false });
  assert.ok(h2.includes('raised') && !/cut|halved/.test(h2), h2);
  const h3 = briefHeadline(summary, null);
  assert.equal(h3, '5 price changes across 3 models', 'no biggest move: the counts line');
  assert.equal(briefHeadline({ day: '2026-12-29', prev_day: '2026-12-28', changes: 0, models: 0 }, null), 'No price changes between 2026-12-28 and 2026-12-29');
  assert.equal(briefHeadline({ day: '2026-12-29', prev_day: '2026-12-28', changes: 1, models: 1 }, null), '1 price change across 1 model', 'singular');
  // a text with no biggest move is the counts line plus the link
  const t = briefText({ day: '2026-12-29', summary, big: null });
  assert.ok(t.includes('5 price changes across 3 models') && t.includes(BRIEF_BOARD_URL));
  assert.ok(t.length <= BRIEF_TEXT_MAX);
});

// ── worker routes ──
const VENICE = { data: [
  { id: 'gemini-4-carbon', type: 'text', model_spec: { name: 'Gemini 4 Carbon', pricing: { input: { usd: 0.225 }, output: { usd: 25 } } } },
  { id: 'z-ai-glm-5-3', type: 'text', model_spec: { name: 'GLM 5.3', pricing: { input: { usd: 1.75 }, output: { usd: 5.5 } } } },
] };
const OPENROUTER = { data: [
  { id: 'google/gemini-4-carbon', name: 'Google: Gemini 4 Carbon', pricing: { prompt: '0.000004', completion: '0.00002' } },
  { id: 'z-ai/glm-5.3', name: 'Z.AI: GLM 5.3', pricing: { prompt: '0.00000175', completion: '0.0000055' } },
] };
const ANTSEED = { data: { listings: [
  { model: 'z-ai-glm-5-3', seller: 's1', input_usd_per_million: '0.5', output_usd_per_million: '0.6', trusted: true },
] }, meta: {} };
const ANTSEED_SUMMARY = { data: { active_users: { sellers: 108 }, windows: { '24h': { buyers: 444, settled_usd: '12323.80' } }, lifetime: { settles: 1327158 } }, meta: {} };
const ANTSEED_SELLERS = { data: { total: 1, sellers: [{ name: 'GesundAI', revenue_24h_usd: '6703.33', revenue_usd: '227781.38', settles: 10, models: 7, live: true }] }, meta: {} };
const SURPLUS_PRICES = { models: [
  { model: 'gemini-4-carbon', displayName: 'Google: Gemini 4 Carbon', providers: [{ provider: 'venice', pricing: { input: 0.225, output: 25 } }] },
] };
const SURPLUS_MARKETS = { markets: [
  { model: 'gemini-4-carbon', best_trusted_input_per_1m: 2000000, best_trusted_output_per_1m: 20000000, best_live_discount_pct: 12, median_live_discount_pct: 5, num_sellers: 12, healthy_seller_count: 9 },
] };
const DIEM_SUPPLY_HEX = '0x' + (37694506118353310000000n).toString(16);
const DIEM_STAKED_HEX = '0x' + (29594085251077697000000n).toString(16);

/** Minimal in-memory D1 for the routes these tests touch: snapshots (read/write), price_index,
 *  daily_changes, request_log, cron_runs. `opts.snapshotsReadFails` makes every snapshots read
 *  throw, so the 503 path is exercised against a DB that cannot be read. */
function fakeD1(opts = {}) {
  const rows = new Map();
  const index = new Map();
  const dailyChanges = new Map();
  const cronRuns = [];
  const reqLog = new Map();
  const briefPosts = new Map();
  let diemLast = null;
  let surplusLast = null;
  const IDX_COLS = ['day', 'median_gap_pct', 'avg_gap_pct', 'matched', 'free_rows', 'source_wins', 'cheapest_blend_usd', 'median_cheapest_usd', 'diem_staked', 'total_models', 'spot_ok', 'surplus_markets', 'surplus_spot_matched', 'created_at', 'updated_at'];
  const indexCols = new Set(IDX_COLS);
  const listCols = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  const checkCols = (cols) => { for (const c of cols) if (!indexCols.has(c)) throw new Error(`no such column: ${c}`); };
  const project = (r, cols) => { const o = {}; for (const c of cols) o[c] = r[c] === undefined ? null : r[c]; return o; };
  const stmt = (sql) => {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async first() {
        if (/SELECT json FROM snapshots WHERE day = \?/.test(sql)) {
          if (opts.snapshotsReadFails) throw new Error('D1 snapshots unreadable');
          return rows.has(args[0]) ? { json: rows.get(args[0]).json } : null;
        }
        if (/SELECT day FROM snapshots WHERE day = \?/.test(sql)) {
          if (opts.snapshotsReadFails) throw new Error('D1 snapshots unreadable');
          return rows.has(args[0]) ? { day: args[0] } : null;
        }
        if (/SELECT day FROM daily_changes WHERE day = \?/.test(sql)) return dailyChanges.has(args[0]) ? { day: args[0] } : null;
        if (/^SELECT (.+) FROM price_index WHERE day = \?$/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          return index.has(args[0]) ? project(index.get(args[0]), cols) : null;
        }
        if (/SELECT supply, staked, share_pct, read_at FROM diem_last/.test(sql)) return diemLast;
        if (/SELECT json, markets, read_at FROM surplus_markets_last/.test(sql)) return surplusLast;
        if (/SELECT day, claimed_at, text FROM brief_posts WHERE day = \?/.test(sql)) return briefPosts.get(args[0]) ?? null;
        if (/SELECT ran_at, day, ok, note FROM cron_runs ORDER BY id DESC LIMIT 1/.test(sql)) {
          const last = cronRuns[cronRuns.length - 1];
          return last ? { ran_at: last.ran_at, day: last.day, ok: last.ok, note: last.note } : null;
        }
        return null;
      },
      async all() {
        if (/SELECT day, json FROM snapshots ORDER BY day DESC LIMIT \?/.test(sql)) {
          if (opts.snapshotsReadFails) throw new Error('D1 snapshots unreadable');
          const list = [...rows.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 60);
          return { results: list.map((r) => ({ day: r.day, json: r.json })) };
        }
        if (/^SELECT (.+) FROM price_index( ORDER BY day DESC LIMIT \?)?$/.test(sql)) {
          const cols = listCols(sql.match(/^SELECT (.+) FROM price_index/)[1]);
          checkCols(cols);
          const limit = /LIMIT \?/.test(sql) ? (args[0] ?? 60) : null;
          const list = [...index.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, limit ?? undefined);
          return { results: list.map((r) => project(r, cols)) };
        }
        if (/SELECT day, changes, models, rose, cut, against_day FROM daily_changes ORDER BY day DESC LIMIT \?/.test(sql)) {
          const list = [...dailyChanges.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, args[0] ?? 90);
          return { results: list.map((r) => ({ ...r })) };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT OR IGNORE INTO snapshots/.test(sql)) { if (!rows.has(args[0])) rows.set(args[0], { day: args[0], json: args[1], created_at: args[2] }); return { success: true }; }
        if (/INSERT OR REPLACE INTO diem_last/.test(sql)) { diemLast = { supply: args[0], staked: args[1], share_pct: args[2], read_at: args[3] }; return { success: true }; }
        if (/INSERT OR REPLACE INTO surplus_markets_last/.test(sql)) { surplusLast = { json: args[0], markets: args[1], read_at: args[2] }; return { success: true }; }
        if (/UPDATE snapshots SET json = \? WHERE day = \?/.test(sql)) { if (rows.has(args[1])) rows.get(args[1]).json = args[0]; return { success: true }; }
        if (/INSERT OR IGNORE INTO daily_changes/.test(sql)) {
          const [day, changes, models, rose, cut, against_day] = args;
          if (!dailyChanges.has(day)) dailyChanges.set(day, { day, changes, models, rose, cut, against_day });
          return { success: true };
        }
        if (/INSERT INTO request_log/.test(sql)) {
          const [day, path_group, path, referer_host, ua_class, hits] = args;
          const key = `${day}|${path_group}|${path}|${referer_host}|${ua_class}`;
          const cur = reqLog.get(key);
          if (cur) cur.hits += hits; else reqLog.set(key, { day, path_group, path, referer_host, ua_class, hits });
          return { success: true };
        }
        if (/INSERT INTO cron_runs/.test(sql)) { cronRuns.push({ ran_at: args[0], day: args[1], ok: args[2], note: args[3] }); return { success: true }; }
        if (/INSERT OR IGNORE INTO brief_posts/.test(sql)) { if (!briefPosts.has(args[0])) briefPosts.set(args[0], { day: args[0], claimed_at: args[1], text: args[2], chars: args[3], checked: args[4] }); return { success: true }; }
        const ins = /^INSERT OR IGNORE INTO price_index \((.+)\) VALUES \(/.exec(sql);
        if (ins) {
          const cols = listCols(ins[1]);
          checkCols(cols);
          const row = {};
          cols.forEach((c, i) => { row[c] = args[i]; });
          if (!index.has(row.day)) index.set(row.day, row);
          return { success: true };
        }
        const upd = /^UPDATE price_index SET (.+) WHERE day = \?$/.exec(sql);
        if (upd) {
          const setCols = upd[1].split(',').map((x) => x.trim().replace(/ = \?$/, ''));
          checkCols(setCols);
          const day = args[args.length - 1];
          const prev = index.get(day);
          if (prev) setCols.forEach((c, i) => { prev[c] = args[i]; });
          return { success: true };
        }
        return { success: true };
      },
    };
    return s;
  };
  return { rows, index, dailyChanges, cronRuns, reqLog, briefPosts, prepare: stmt, async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; } };
}

function stubFetch() {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('https://api.venice.ai/')) return j(VENICE);
    if (u.startsWith('https://openrouter.ai/')) return j(OPENROUTER);
    if (u.startsWith('https://antseedstats.com/api/v1/prices')) return j(ANTSEED);
    if (u.startsWith('https://antseedstats.com/api/v1/network/summary')) return j(ANTSEED_SUMMARY);
    if (u.startsWith('https://antseedstats.com/api/v1/sellers')) return j(ANTSEED_SELLERS);
    if (u.startsWith('https://api.surplusintelligence.ai/v1/prices')) return j(SURPLUS_PRICES);
    if (u.startsWith('https://api.surplusintelligence.ai/api/markets')) return j(SURPLUS_MARKETS);
    if (/base\.org|publicnode|llamarpc|merkle|drpc/.test(u)) {
      const body = JSON.parse(init.body ?? '{}');
      return j({ jsonrpc: '2.0', id: 1, result: String(body?.params?.[0]?.data ?? '').startsWith('0x18160ddd') ? DIEM_SUPPLY_HEX : DIEM_STAKED_HEX });
    }
    return new Response('down', { status: 503 });
  };
}

let seq = 0;
const freshModule = async () => await import(`../worker/index.js?brief=${++seq}`);
const freshWorker = async () => (await freshModule()).default;
const call = async (worker, env, path, init = {}) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + path, init), env, { waitUntil: (p) => { waits.push(p); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* svg/png */ }
  await Promise.all(waits);
  return { res, text, body };
};

const DAY = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

/** Two stored snapshots (yesterday and the day before) with a real halving, plus today's live read. */
function seededDb() {
  const db = fakeD1();
  const yday = DAY(1);
  const dbyday = DAY(2);
  const snap = (day, veniceInput, surplusInput) => JSON.stringify({
    day, fetched_at: `${day}T05:00:00.000Z`,
    rows: [
      { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [veniceInput, 25], o: [4, 20], a: null, x: [surplusInput, 0.02], f: 0 },
      { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: null, x: null, f: 0 },
    ],
    diem: { supply: 37694.5, staked: 29594.1, share_pct: 78.51 },
    antseed: { sellers: 100, settled_24h_usd: '11000.00', models: 1 },
    surplus: { markets: 1, reference_models: 1, spot_ok: true },
  });
  db.rows.set(dbyday, { day: dbyday, json: snap(dbyday, 0.45, 0.004), created_at: `${dbyday}T05:00:00.000Z` });
  db.rows.set(yday, { day: yday, json: snap(yday, 0.225, 0.002), created_at: `${yday}T05:00:00.000Z` });
  return { db, yday, dbyday };
}

await test('worker: GET /api/daily-brief computes the brief from the two latest stored snapshots (never from the live read)', async () => {
  stubFetch();
  const worker = await freshWorker();
  const { db, yday, dbyday } = seededDb();
  const env = { DB: db };
  const { res, body } = await call(worker, env, '/api/daily-brief');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(body.day, yday, 'the latest stored day');
  assert.equal(body.prev_day, dbyday, 'against the stored day before it');
  assert.equal(body.cached, false);
  assert.equal(body.cache_seconds, BRIEF_CACHE_SECONDS);
  assert.equal(BRIEF_CACHE_SECONDS, 300);
  // the stored pair halved gemini-4-carbon venice input 0.45 -> 0.225 (a posted list price) and moved
  // the surplus SPOT ask 0.004 -> 0.002 (v57: reported apart in spot_moves, never counted here)
  assert.equal(body.diff_checked, true);
  assert.equal(body.counts.changes, 1, 'one posted-list move: the venice input');
  assert.equal(body.counts.cut, 1, 'the stored posted-list move is a cut');
  assert.equal(body.counts.halved, 1, 'and a halving');
  assert.equal(body.counts.raised, 0, 'nothing rose in the stored pair');
  assert.equal(body.spot_moves.changes, 1, 'the surplus spot move is reported apart');
  assert.equal(body.spot_moves.biggest.spot, true, 'the spot move carries spot: true in spot_moves');
  assert.equal(body.spot_moves.biggest.source, 'surplus');
  assert.equal(body.spot_moves.note, BRIEF_SPOT_MOVES_NOTE, 'spot_moves says what a spot price is');
  assert.ok(body.biggest, 'a biggest move');
  assert.equal(body.biggest.slug, 'gemini-4-carbon');
  assert.equal(body.biggest.from, 0.45);
  assert.equal(body.biggest.to, 0.225);
  assert.equal(body.biggest.word, 'cut');
  assert.equal(body.biggest.direction, 'halved');
  assert.ok(/cut|halved/.test(body.headline) && !/raised|doubled/.test(body.headline), `headline: ${body.headline}`);
  assert.ok(body.text.length <= BRIEF_TEXT_MAX, `text ${body.text.length} <= 250`);
  assert.ok(body.text.includes(BRIEF_BOARD_URL));
  assert.ok(/cut|halved/.test(body.text) && !/raised|doubled/.test(body.text), `text: ${body.text}`);
  // every direction word is backed by the pair beside it
  for (const d of body.directions_from) {
    const redo = moveDirection(d.from, d.to);
    assert.equal(d.word, redo.word);
    assert.equal(d.direction, redo.direction);
  }
  assert.equal(body.by_venue.venice, 1, 'the venice posted-list move');
  assert.equal(body.by_venue.surplus, 0, 'v57: the surplus spot ask is never counted in by_venue');
  assert.equal(body.top_movers.some((m) => m.spot === true), false, 'no spot move in top_movers');
  assert.equal(body.board_url, BRIEF_BOARD_URL);
  // the route reads the stored snapshots and nothing else: it did not snapshot today and did not
  // fetch a price list, so the two seeded days are the only inputs
  assert.deepEqual(body.snapshot_days, [dbyday, yday], 'only the two stored days, no live read and no write');
  assert.equal(db.rows.size, 2, 'the brief route wrote no snapshot of its own');
  assert.equal(body.counts.changes, 1, 'exactly one posted-list move: the venice input');
});

await test('worker: /api/daily-brief is 5-minute cached, ?fresh=1 bypasses it, and a new stored day is never served the old brief', async () => {
  stubFetch();
  const worker = await freshWorker();
  const { db, yday, dbyday } = seededDb();
  const env = { DB: db };
  const a = await call(worker, env, '/api/daily-brief');
  assert.equal(a.body.cached, false);
  const b = await call(worker, env, '/api/daily-brief');
  assert.equal(b.body.cached, true, 'the second read is the cached brief');
  assert.equal(b.body.day, a.body.day);
  assert.equal(b.body.text, a.body.text);
  const c = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(c.body.cached, false, '?fresh=1 bypasses the cache');
  assert.equal(c.body.day, a.body.day);
  // a new stored day changes the pair: the cache is keyed by the two days, so the brief moves with them
  const today = DAY(0);
  db.rows.set(today, { day: today, json: JSON.stringify({ day: today, fetched_at: `${today}T05:00:00.000Z`, rows: [
    { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [0.9, 25], o: [4, 20], a: null, x: null, f: 0 },
    { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: null, x: null, f: 0 },
  ], diem: null, antseed: null, surplus: null }), created_at: `${today}T05:00:00.000Z` });
  const d = await call(worker, env, '/api/daily-brief');
  assert.equal(d.body.day, today, 'the new stored day is now the latest');
  assert.equal(d.body.prev_day, yday, 'against the day before it');
  assert.equal(d.body.biggest.from, 0.225, 'the new pair is 0.225 -> 0.9');
  assert.equal(d.body.biggest.to, 0.9);
  assert.equal(d.body.biggest.word, 'raised');
  assert.equal(d.body.biggest.direction, 'doubled');
  assert.ok(/raised|doubled/.test(d.body.text) && !/cut|halved/.test(d.body.text), `text: ${d.body.text}`);
  assert.notEqual(d.body.day, dbyday);
});

await test('worker: one stored day only is 503 unavailable:true (first stored day), never a brief of zeros', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  // an empty DB: no snapshot stored at all (the brief route writes nothing and reads no price list)
  const first = await call(worker, env, '/api/daily-brief');
  assert.equal(first.res.status, 503);
  assert.equal(first.res.headers.get('cache-control'), 'no-store');
  assert.equal(first.body.unavailable, true);
  assert.equal(first.body.diff_checked, false);
  assert.ok(first.body.error.includes('daily brief unavailable'));
  assert.ok(/no snapshot is stored/.test(first.body.error), first.body.error);
  assert.equal(first.body.counts, undefined, 'no counts at all, never zeros');
  assert.equal(first.body.text, undefined, 'no ready-to-post text');
  assert.equal(first.body.day, null, 'no day to name');
  assert.equal(first.body.prev_day, null);
  assert.equal(db.rows.size, 0, 'the brief route wrote no snapshot');
  // one stored day (today, written by another route): still nothing before it to compare against
  const today = DAY(0);
  db.rows.set(today, { day: today, json: JSON.stringify({ day: today, rows: [{ k: 'g', s: 'g', v: [1, 2], o: null, a: null, x: null, f: 0 }] }), created_at: `${today}T00:05:00.000Z` });
  const w2 = await freshWorker();
  const second = await call(w2, env, '/api/daily-brief');
  assert.equal(second.res.status, 503);
  assert.equal(second.body.unavailable, true);
  assert.equal(second.body.diff_checked, false);
  assert.equal(second.body.day, today, 'names the one day it does have');
  assert.equal(second.body.prev_day, null);
  assert.ok(/first stored day/.test(second.body.error), second.body.error);
  assert.equal(second.body.counts, undefined);
});

await test('worker: an unreadable snapshots table is 503 unavailable:true, never zeros and never a 200', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1({ snapshotsReadFails: true });
  const env = { DB: db };
  const { res, body } = await call(worker, env, '/api/daily-brief');
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(body.unavailable, true);
  assert.equal(body.diff_checked, false);
  assert.ok(body.error.includes('could not be read'), body.error);
  assert.equal(body.counts, undefined);
  assert.equal(body.by_venue, undefined);
  assert.equal(body.text, undefined);
  assert.ok(!/NaN|undefined|"changes":0/.test(JSON.stringify(body)), 'never a zero count');
  // no DB bound at all: the same honest 503
  const noDb = await call(worker, {}, '/api/daily-brief');
  assert.equal(noDb.res.status, 503);
  assert.equal(noDb.body.unavailable, true);
});

await test('worker: /card/brief.svg and /card/brief.png render the day brief, and an unavailable brief draws "no data yet"', async () => {
  stubFetch();
  const worker = await freshWorker();
  const { db, yday, dbyday } = seededDb();
  // the card route reads the live board and stores today's snapshot (0.225 venice), so make the day
  // before it 0.45: today against yesterday is the halving this card must draw
  db.rows.set(yday, { day: yday, json: JSON.stringify({ day: yday, fetched_at: `${yday}T05:00:00.000Z`, rows: [
    // the surplus spot ask matches the live read ($2 / $20) so only the venice input moves: 0.45 -> 0.225
    { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [0.45, 25], o: [4, 20], a: null, x: [2, 20], f: 0 },
    { k: 'zaiglm53', s: 'z-ai-glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: null, x: null, f: 0 },
  ], diem: null, antseed: null, surplus: null }), created_at: `${yday}T05:00:00.000Z` });
  db.rows.delete(dbyday);
  const env = { DB: db };
  const today = DAY(0);
  const svg = await call(worker, env, '/card/brief.svg');
  assert.equal(svg.res.status, 200);
  assert.equal(svg.res.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.ok(svg.text.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.text.includes('viewBox="0 0 1200 630"'));
  assert.ok(svg.text.includes('The daily brief'));
  assert.ok(svg.text.includes(today) && svg.text.includes(yday), 'names the two days compared');
  assert.ok(svg.text.includes('0.45') && svg.text.includes('0.225'), 'prints the old and new price of the biggest move');
  assert.ok(svg.text.includes('input halved: $0.45 -&gt; $0.225'), 'and the direction word its pair supports');
  assert.ok(svg.text.includes('cut 1 - raised 0'), 'the counts line: one cut, nothing raised');
  assert.ok(!/doubled/.test(svg.text), 'never the wrong direction word for a price that halved');
  assert.ok(!/\braised [1-9]/.test(svg.text), 'and no rise is counted');
  assert.ok(!/NaN|undefined/.test(svg.text));
  assert.ok(!/<script|href=|xlink/.test(svg.text), 'loads nothing external');
  // the PNG is the same card
  const png = await worker.fetch(new Request('https://app-price-board.example/card/brief.png'), env, {});
  assert.equal(png.status, 200);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.equal(png.headers.get('cache-control'), 'public, max-age=600');
  const bytes = Buffer.from(new Uint8Array(await png.arrayBuffer()));
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  assert.equal(bytes.readUInt32BE(16), 1200, '1200 wide');
  assert.equal(bytes.readUInt32BE(20), 630, '630 tall');
  assert.ok(bytes.length > 5000);
  // aliases resolve to the same card
  assert.equal(resolveCardName('daily-brief'), 'brief');
  assert.equal(resolveCardName('brief.png'), 'brief');
  const alias = await call(worker, env, '/card/daily-brief.svg');
  assert.equal(alias.text, svg.text);
  // one stored day only: the card says no data yet, never a 0 and never an invented move
  const w2 = await freshWorker();
  const empty = { DB: fakeD1() };
  const noData = await call(w2, empty, '/card/brief.svg');
  assert.equal(noData.res.status, 200);
  assert.ok(noData.text.includes('no data yet'), 'honest empty state');
  assert.ok(!/\bcut\b|\braised\b|\bhalved\b|\bdoubled\b/.test(noData.text), 'no direction word when there is no comparison');
  assert.ok(!/>0<\/text>/.test(noData.text), 'no 0 drawn for a missing brief');
  assert.ok(!/NaN|undefined/.test(noData.text));
  const noDataPng = await w2.fetch(new Request('https://app-price-board.example/card/brief.png'), empty, {});
  assert.equal(noDataPng.status, 200);
  assert.equal(noDataPng.headers.get('content-type'), 'image/png');
});

await test('worker: the brief route and card are named in llms.txt, /api/stats, the sitemap and the 404 list', async () => {
  stubFetch();
  const worker = await freshWorker();
  const { db } = seededDb();
  const env = { DB: db };
  const llms = await call(worker, env, '/llms.txt');
  for (const s of ['/api/daily-brief', '/card/brief.svg', '/card/brief.png', 'diff_checked', '250 characters', 'brief, gaps']) {
    assert.ok(llms.text.includes(s), `llms.txt names ${s}`);
  }
  const stats = await call(worker, env, '/api/stats');
  assert.equal(stats.body.daily_brief, '/api/daily-brief');
  assert.equal(stats.body.brief_card_png, '/card/brief.png');
  assert.ok(stats.body.cards.includes('/card/brief.svg'), '/api/stats lists the brief card');
  const nf = await call(worker, env, '/api/nope');
  assert.ok(nf.body.endpoints.includes('/api/daily-brief'), 'the 404 list names the brief');
  assert.ok(nf.body.endpoints.includes('/card/brief.png'), 'and the brief card');
  const sm = await call(worker, env, '/sitemap.xml');
  assert.ok(sm.text.includes('<loc>https://app-price-board.example/api/daily-brief</loc>'), 'sitemap lists the brief');
  const cards = await call(worker, env, '/cards');
  assert.ok(cards.text.includes('/card/brief.svg') && cards.text.includes('/card/brief.png'), 'the gallery lists the brief card');
});

await test('worker: the brief card prints the gap count and its median, and says nothing when the gaps were not measured', () => {
  const base = { fetched_at: '2026-12-29T06:00:00Z' };
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.ok(b.gaps.models_with_gap >= 2);
  const svg = statCardSvg('brief', { ...base, brief: b }, { at: base.fetched_at });
  assert.ok(svg.includes(`gaps on ${b.gaps.models_with_gap} models`), `the gap count is drawn: ${svg.match(/>[^<]*gaps on[^<]*</)?.[0]}`);
  assert.ok(svg.includes(`${b.gaps.median_gap_pct}%`), 'and the median gap %');
  assert.ok(!/NaN|undefined/.test(svg));
  // a brief whose snapshots carried no rows to measure a gap on: no gap line at all, never a 0
  const noGap = { ...b, gaps: { unavailable: true, reason: 'neither stored snapshot carries rows', models_with_gap: null } };
  const svgNo = statCardSvg('brief', { ...base, brief: noGap }, { at: base.fetched_at });
  assert.ok(!/gaps on/.test(svgNo), 'no gap line when the gap could not be measured');
  assert.ok(!/NaN|undefined/.test(svgNo));
  // a brief that carries no gaps block at all (an older shape): still draws, no crash
  const bare = { ...b };
  delete bare.gaps;
  const svgBare = statCardSvg('brief', { ...base, brief: bare }, { at: base.fetched_at });
  assert.ok(svgBare.startsWith('<svg') && !/NaN|undefined/.test(svgBare));
});

await test('worker: the brief card is in CARD_NAMES, draws clean SVG for a brief with no changes and for a failed read', async () => {
  assert.ok(CARD_NAMES.includes('brief'), 'brief is a card name');
  assert.equal(CARD_NAMES.length, 11);
  const base = { fetched_at: '2026-12-29T06:00:00.000Z' };
  // no changes at all
  const none = dailyBrief({
    cur: { day: '2026-12-29', rows: [{ k: 's', s: 'same', v: [1, 2], o: null, a: null, x: null }] },
    prev: { day: '2026-12-28', rows: [{ k: 's', s: 'same', v: [1, 2], o: null, a: null, x: null }] },
  });
  const svgNone = statCardSvg('brief', { ...base, brief: none }, { at: base.fetched_at });
  assert.ok(svgNone && svgNone.startsWith('<svg'), 'renders');
  assert.ok(svgNone.includes('no price change'), 'says no price change');
  assert.ok(!/NaN|undefined/.test(svgNone));
  assert.ok(!/\braised\b|\bdoubled\b|\bhalved\b/.test(svgNone), 'no direction word when nothing moved');
  // a failed brief: the honest empty state, never a 0 and never a crash
  const failed = statCardSvg('brief', { ...base, brief: { unavailable: true, reason: 'the stored snapshots could not be read from D1' } }, { at: base.fetched_at });
  assert.ok(failed.includes('no data yet') && failed.includes('could not be read'));
  assert.ok(!/>0<\/text>/.test(failed));
  // no brief object at all (a card drawn without the brief): still the honest empty state
  const bare = statCardSvg('brief', { ...base }, { at: base.fetched_at });
  assert.ok(bare.includes('no data yet'));
  // and the PNG path encodes
  const out = await statCardPng('brief', { ...base, brief: none }, { at: base.fetched_at });
  assert.equal(out.width, 1200);
  assert.equal(out.height, 630);
  // text stays inside the card for a long slug
  const longSlug = 'a-very-long-model-slug-that-keeps-going-and-going-for-a-while-v2-preview';
  const longBrief = dailyBrief({
    cur: { day: '2026-12-29', rows: [{ k: 'l', s: longSlug, v: [1.5, 2], o: null, a: null, x: null }] },
    prev: { day: '2026-12-28', rows: [{ k: 'l', s: longSlug, v: [1, 2], o: null, a: null, x: null }] },
  });
  const list = cardDrawList('brief', { ...base, brief: longBrief, counts: { matched_total: 141, matched_all_fresh: 141, matched_with_stale_flagged: 0 } }, { at: base.fetched_at });
  for (const it of list.items) {
    if (it.t !== 'text') continue;
    assert.ok(it.x >= 0 && it.x <= 1200, `text x inside: ${it.text}`);
    assert.ok(it.y > 0 && it.y <= 630, `text y inside: ${it.text}`);
    assert.ok(/^[\x20-\x7e]*$/.test(it.text), `ascii text: ${it.text}`);
  }
  const svgLong = statCardSvg('brief', { ...base, brief: longBrief }, { at: base.fetched_at });
  assert.ok(!/NaN|undefined/.test(svgLong));
});

await test('worker: /api/daily-brief carries a post block: text <= 250, card urls, checked:true, the direction words', async () => {
  stubFetch();
  const worker = await freshWorker();
  const { db, yday, dbyday } = seededDb();
  const env = { DB: db };
  const { body } = await call(worker, env, '/api/daily-brief');
  assert.ok(body.post, 'the post block is there');
  assert.equal(body.post.day, yday);
  assert.equal(body.post.prev_day, dbyday);
  assert.equal(body.post.text, body.text, 'the same text the brief carries');
  assert.ok(body.post.text.length <= 250);
  assert.equal(body.post.text_chars, body.post.text.length);
  assert.equal(body.post.headline, body.headline);
  assert.equal(body.post.checked, true, 'the text passed the check against the stored diff');
  assert.equal(body.post.card_png, 'https://app-price-board.example/card/brief.png');
  assert.equal(body.post.card_svg, 'https://app-price-board.example/card/brief.svg');
  assert.ok(body.post.board_url.startsWith('https://app-price-board.example'));
  assert.deepEqual(body.post.direction_words.sort(), ['halved'], 'the day halved: the only direction word is halved');
  assert.ok(!/raised|doubled/.test(body.post.text), `no rise word in a halving day: ${body.post.text}`);
});

await test('worker: the daily_brief_post tool claims the day post once and refuses a second claim the same day', async () => {
  stubFetch();
  const worker = await freshModule();
  const { db, yday } = seededDb();
  const env = { DB: db };
  const first = await worker.tools.daily_brief_post({ claim: true }, env);
  assert.equal(first.claimed, true, 'the first claim of the day wins');
  assert.equal(first.day, yday);
  assert.equal(first.checked, true, 'the claimed text passed the diff check');
  assert.ok(first.text.length <= 250);
  assert.ok(first.text.includes(BRIEF_BOARD_URL));
  assert.equal(first.card_png, 'https://app-runway.automato.workers.dev/card/brief.png', 'the default board origin when none is given');
  assert.ok(first.claimed_at);
  assert.equal(db.briefPosts.size, 1, 'the claim is recorded in brief_posts');
  // a second claim the same day is refused, with the text that was already claimed
  const second = await worker.tools.daily_brief_post({ claim: true }, env);
  assert.equal(second.claimed, false, 'a second claim the same day is refused');
  assert.equal(second.already_claimed, true);
  assert.equal(second.text, first.text, 'it carries the text that was already claimed');
  assert.ok(/do not post it again/.test(second.note));
  assert.equal(db.briefPosts.size, 1, 'no second row');
  // the read without claim:true returns the brief and claims nothing
  const w2 = await freshModule();
  const { db: db2 } = seededDb();
  const read = await w2.tools.daily_brief_post({}, { DB: db2 });
  assert.equal(read.day, yday);
  assert.equal(db2.briefPosts.size, 0, 'a read claims nothing');
  // a day with no stored pair: nothing to post, unavailable:true, and no claim row
  const w3 = await freshModule();
  const db3 = fakeD1();
  const none = await w3.tools.daily_brief_post({ claim: true }, { DB: db3 });
  assert.equal(none.unavailable, true);
  assert.equal(none.status, 503);
  assert.equal(db3.briefPosts.size, 0, 'an unavailable brief claims nothing');
});

await test('checkTextAgainstBrief: a wrong direction word or an invented price is refused; the brief own text passes', () => {
  const prev = { day: '2026-12-28', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.45, 25], o: null, a: null, x: null }] };
  const cur = { day: '2026-12-29', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: null, a: null, x: null }] };
  const b = dailyBrief({ cur, prev });
  assert.deepEqual(checkTextAgainstBrief(b, b.text), { ok: true, problems: [] }, 'the brief own text passes');
  assert.deepEqual(checkTextAgainstBrief(b, b.headline), { ok: true, problems: [] }, 'its headline passes');
  const wrong = checkTextAgainstBrief(b, 'Venice doubled gemini-4-carbon input $0.45 -> $0.225. https://app-runway.automato.workers.dev');
  assert.equal(wrong.ok, false, 'a halving day cannot say doubled');
  assert.ok(wrong.problems.some((p) => p.includes('doubled')), wrong.problems.join('; '));
  const raised = checkTextAgainstBrief(b, 'Venice raised 9 prices.');
  assert.equal(raised.ok, false);
  const price = checkTextAgainstBrief(b, 'Venice cut gemini-4-carbon to $7.00.');
  assert.equal(price.ok, false);
  assert.ok(price.problems.some((p) => p.includes('$7.00')), price.problems.join('; '));
  // an unavailable brief cannot vouch for any text
  assert.equal(checkTextAgainstBrief({ unavailable: true }, 'anything').ok, false);
  // a day with no change: a direction word is refused
  const none = dailyBrief({
    cur: { day: '2026-12-29', rows: [{ k: 'g', s: 'g', v: [1, 2], o: null, a: null, x: null }] },
    prev: { day: '2026-12-28', rows: [{ k: 'g', s: 'g', v: [1, 2], o: null, a: null, x: null }] },
  });
  assert.deepEqual(checkTextAgainstBrief(none, none.text), { ok: true, problems: [] }, 'the no-change text passes');
  assert.equal(checkTextAgainstBrief(none, 'Venice cut prices today').ok, false, 'no move: a direction word is refused');
});


// ── v16: the coverage alarm on the daily diff (promised to gohort) ──
// The diff compares only the models matched on both days, so a partial fetch can silently shrink
// it. TWO GATES IN SERIES: per-row presence decides whether a model may be NAMED (its row is in
// both stored days), and the overlap share (90% of the smaller day) gates only the AGGREGATE — the
// day total, the by-venue split, the dominant-venue claim and the gap (all null, never 0).

/** n shared models, then `extra` only on prev and `fresh` only on today. */
const mk = (day, n, extra = 0, fresh = 0, price = 1) => ({
  day,
  rows: [
    ...Array.from({ length: n }, (_, i) => ({ k: `m${i}`, s: `m-${i}`, v: [price, price * 2], o: null, a: null, x: null, f: 0 })),
    ...Array.from({ length: extra }, (_, i) => ({ k: `old${i}`, s: `old-${i}`, v: [1, 2], o: null, a: null, x: null, f: 0 })),
    ...Array.from({ length: fresh }, (_, i) => ({ k: `new${i}`, s: `new-${i}`, v: [1, 2], o: null, a: null, x: null, f: 0 })),
  ],
});

await test('diffCoverage: full overlap — coverage 1, alarm false, dropped 0, label and rule stated', () => {
  const cov = diffCoverage(mk('2026-12-28', 100), mk('2026-12-29', 100, 0, 0, 0.5));
  assert.equal(cov.coverage, 1);
  assert.equal(cov.overlap, 100);
  assert.equal(cov.smaller_day, 100);
  assert.equal(cov.alarm, false);
  assert.equal(cov.dropped, 0);
  assert.equal(cov.added, 0);
  assert.equal(cov.threshold, 0.9);
  assert.equal(COVERAGE_THRESHOLD, 0.9);
  assert.equal(cov.rule, COVERAGE_RULE);
  assert.ok(cov.rule.includes('at least 90%'), cov.rule);
  assert.equal(cov.label, 'Coverage: 100% (100 of 100 models matched, 0 dropped)');
  assert.equal(coverageLabel(cov), cov.label);
  // a real dropped row: 4 models left the board today (100 rows yesterday, 96 today), 96 of 96 matched
  const dropped = diffCoverage(mk('2026-12-28', 96, 4, 0), mk('2026-12-29', 96, 0, 0));
  assert.equal(dropped.overlap, 96);
  assert.equal(dropped.smaller_day, 96, 'the smaller day is today: 96 rows');
  assert.equal(dropped.coverage, 1, 'every model on the smaller day matched');
  assert.equal(dropped.dropped, 4);
  assert.equal(dropped.added, 0);
  assert.equal(dropped.alarm, false);
  assert.equal(dropped.label, 'Coverage: 100% (96 of 96 models matched, 4 dropped)');
  // 4 dropped of 100 matched the other way: 100 rows both days, 96 of 100 matched = 96%, no alarm
  const dropped2 = diffCoverage(mk('2026-12-28', 96, 4, 0), mk('2026-12-29', 96, 0, 4));
  assert.equal(dropped2.overlap, 96);
  assert.equal(dropped2.smaller_day, 100);
  assert.equal(dropped2.coverage, 0.96);
  assert.equal(dropped2.dropped, 4);
  assert.equal(dropped2.added, 4);
  assert.equal(dropped2.alarm, false, '96% is above the threshold: the gap is shown with 4 dropped beside it');
  assert.equal(dropped2.label, 'Coverage: 96% (96 of 100 models matched, 4 dropped)');
});

await test('diffCoverage: 92% of the smaller day — alarm false, gap shown, dropped count carried', () => {
  // 100 models yesterday, 100 today, 8 of yesterday absent today and 8 new: 92 matched of 100
  const cov = diffCoverage(mk('2026-12-28', 92, 8, 0), mk('2026-12-29', 92, 0, 8));
  assert.equal(cov.overlap, 92);
  assert.equal(cov.smaller_day, 100);
  assert.equal(cov.coverage, 0.92);
  assert.equal(cov.alarm, false, '92% is at or above the 90% threshold');
  assert.equal(cov.dropped, 8);
  assert.equal(cov.added, 8);
  assert.equal(cov.label, 'Coverage: 92% (92 of 100 models matched, 8 dropped)');
  // the brief shows the gap and carries the dropped count, not an alarm
  const b = dailyBrief({ cur: mk('2026-12-29', 92, 0, 8, 0.5), prev: mk('2026-12-28', 92, 8, 0) });
  assert.equal(b.low_coverage, false);
  assert.equal(b.coverage.alarm, false);
  assert.equal(b.coverage.dropped, 8);
  assert.equal(b.gaps.suppressed, undefined, 'the gap is measured, not suppressed');
  assert.ok(Number.isInteger(b.gaps.models_with_gap), 'the gap count is a number');
  assert.ok(/cut|halved/.test(b.text), `a normal day still states its direction: ${b.text}`);
});

// v16 (gohort's rule): the two gates in series. Per-row presence decides whether a model may be
// NAMED (a row present in both stored days carries two stored values, so its move is true whatever
// the day's overlap); the overlap share gates only the AGGREGATE — the day total, the by-venue
// split, the dominant-venue claim and the gap, which are summed over a partial comparison.
await test('diffCoverage: 85% of the smaller day — aggregate suppressed, the row-backed move still named', () => {
  // 100 models yesterday (85 shared + 15 gone), 100 today (85 shared + 15 new): 85 of 100 matched
  const prev = mk('2026-12-28', 85, 15, 0);
  const cur = mk('2026-12-29', 85, 0, 15, 0.5);
  const cov = diffCoverage(prev, cur);
  assert.equal(cov.overlap, 85);
  assert.equal(cov.smaller_day, 100);
  assert.equal(cov.coverage, 0.85);
  assert.equal(cov.alarm, true, '85% is below the 90% threshold');
  assert.equal(cov.dropped, 15);
  assert.equal(cov.added, 15);
  assert.equal(cov.label, 'Coverage: 85% (85 of 100 models matched, 15 dropped)');
  assert.equal(cov.naming_rule, COVERAGE_NAMING_RULE, 'the coverage object carries the naming rule too');
  const b = dailyBrief({ cur, prev });
  assert.equal(b.low_coverage, true);
  assert.equal(b.coverage.alarm, true);
  // the gates: per-row naming always on, the aggregate off
  assert.deepEqual(b.gates, { per_row: 'always', aggregate: false, state: 'low_coverage', threshold: 0.9, rule: COVERAGE_RULE, naming_rule: COVERAGE_NAMING_RULE });
  // the AGGREGATE is suppressed: every count null, never 0
  assert.equal(b.counts.suppressed, true);
  assert.equal(b.counts.changes, null, 'the day total is null, never 0');
  assert.equal(b.counts.models, null);
  assert.equal(b.counts.cut, null);
  assert.equal(b.counts.raised, null);
  assert.equal(b.counts.halved, null);
  assert.equal(b.counts.doubled, null);
  assert.ok(b.counts.reason.includes('coverage 85% is below the 90% threshold'), b.counts.reason);
  assert.equal(b.by_venue, null, 'no by-venue split: it is an aggregate');
  assert.equal(b.dominant, null, 'no dominant-venue claim: it is an aggregate');
  // the gap is suppressed: null, never 0
  assert.equal(b.gaps.suppressed, true);
  assert.equal(b.gaps.models_with_gap, null, 'the gap count is null, never 0');
  assert.equal(b.gaps.median_gap_pct, null);
  assert.equal(b.gaps.widest, null);
  assert.equal(b.gaps.alarm, true);
  assert.equal(b.gaps.reason, 'no gap: coverage 85% is below the 90% threshold');
  assert.equal(coverageGapReason(b.coverage), b.gaps.reason);
  // the row-backed move IS named: m-0's row is in both stored days, 1.00 -> 0.50 on venice output
  assert.ok(b.biggest, 'a row-backed move is carried');
  assert.equal(b.biggest.slug, 'm-0');
  assert.equal(b.biggest.direction, 'halved');
  assert.deepEqual(b.named_models, ['m-0'], 'exactly the row-backed model is named');
  assert.ok(b.nameable_models === 85, '85 rows are present in both stored days');
  assert.ok(b.named_models.every((s) => /^m-\d+$/.test(s)), `no one-day-only row is named: ${b.named_models}`);
  // the brief text and headline carry the coverage line, name the row-backed move, and claim NO
  // day total and NO gap
  assert.ok(b.headline.includes('85%'), `headline names the coverage: ${b.headline}`);
  assert.ok(b.headline.includes('below the 90% threshold'), b.headline);
  assert.ok(b.headline.includes('m-0') && b.headline.includes('halved'), `headline names the row-backed move: ${b.headline}`);
  assert.ok(b.text.includes('85%'), b.text);
  assert.ok(b.text.includes('m-0'), b.text);
  assert.ok(b.text.includes(BRIEF_BOARD_URL), 'still carries the board link');
  assert.ok(b.text.length <= BRIEF_TEXT_MAX, `text ${b.text.length} <= 250`);
  for (const field of ['headline', 'text']) {
    assert.equal(/\bgaps?\b/i.test(b[field]), false, `${field} states no gap on a low-coverage day: ${b[field]}`);
    assert.equal(/\b\d+ price change/.test(b[field]), false, `${field} states no day total on a low-coverage day: ${b[field]}`);
    assert.ok(/not reported/.test(b[field]), `${field} says the day total is not reported: ${b[field]}`);
  }
  // the direction word in the text is the one read off the row-backed pair (never typed in)
  assert.equal(b.directions_from.length > 0, true, 'the pairs are still listed');
  assert.equal(b.directions_from.every((d) => /^m-\d+$/.test(d.slug)), true, 'every listed pair is on a row in both days');
  // checkTextAgainstBrief: the brief own text passes; a day total, a gap and a wrong word are refused
  assert.deepEqual(checkTextAgainstBrief(b, b.text), { ok: true, problems: [] });
  assert.deepEqual(checkTextAgainstBrief(b, b.headline), { ok: true, problems: [] });
  const total = checkTextAgainstBrief(b, '12-29: 85 price changes across 85 models. https://app-runway.automato.workers.dev');
  assert.equal(total.ok, false, 'a day total is refused on a low-coverage day');
  assert.ok(total.problems.some((p) => /day total/.test(p)), total.problems.join('; '));
  const gap = checkTextAgainstBrief(b, '12-29: Venice cut m-0 input 1.00 -> 0.50, gaps on 3 models. https://app-runway.automato.workers.dev');
  assert.equal(gap.ok, false, 'a gap claim is refused on a low-coverage day');
  assert.ok(gap.problems.some((p) => /gap/.test(p)), gap.problems.join('; '));
  const wrongWord = checkTextAgainstBrief(b, '12-29: Venice doubled m-0 input 1.00 -> 0.50. https://app-runway.automato.workers.dev');
  assert.equal(wrongWord.ok, false, 'a direction word the row-backed pair does not support is refused');
  const otherModel = checkTextAgainstBrief(b, '12-29: Venice halved m-1 input 1.00 -> 0.50. https://app-runway.automato.workers.dev');
  assert.equal(otherModel.ok, false, 'a second model cannot be named on a low-coverage day');
  // the card draws the coverage, the row-backed move, and no gap count
  const svg = statCardSvg('brief', { fetched_at: '2026-12-29T06:00:00.000Z', brief: b }, { at: '2026-12-29T06:00:00.000Z' });
  assert.ok(svg.includes('LOW COVERAGE'), 'the card says low coverage');
  assert.ok(svg.includes('85%'), 'and prints the coverage %');
  assert.ok(svg.includes('m-0'), 'and names the row-backed model');
  assert.ok(svg.includes('NO DAY TOTAL'), 'and that the day total is not reported');
  assert.ok(!/gaps on/.test(svg), 'no gap count drawn on a low-coverage day');
  assert.ok(!/NaN|undefined/.test(svg));
});

await test('coverageGates, gateAggregate, presentBothDays, namedModels: the two gates as plain functions', () => {
  // gates: per-row always on; aggregate only when the coverage is measured and at or above 90%
  const shown = coverageGates({ coverage: 0.95, alarm: false, threshold: 0.9 });
  assert.equal(shown.per_row, 'always');
  assert.equal(shown.aggregate, true);
  assert.equal(shown.state, 'shown');
  assert.equal(shown.naming_rule, COVERAGE_NAMING_RULE);
  const low = coverageGates({ coverage: 0.85, alarm: true, threshold: 0.9 });
  assert.equal(low.aggregate, false);
  assert.equal(low.state, 'low_coverage');
  assert.equal(low.per_row, 'always', 'a thin day does not switch the per-row gate off');
  const un = coverageGates({ coverage: null, alarm: null, threshold: 0.9 });
  assert.equal(un.aggregate, false, 'an unmeasurable coverage gates the aggregate off');
  assert.equal(un.state, 'not_measurable');
  assert.equal(coverageGates(null).aggregate, false);
  // gateAggregate: a shown day keeps its counts untouched (no extra keys), a gated day nulls each
  const counts = { changes: 5, models: 3, cut: 2, raised: 3, halved: 1, doubled: 0 };
  assert.deepEqual(gateAggregate(counts, { coverage: 0.95, alarm: false, threshold: 0.9 }), counts, 'a shown day keeps its counts as-is');
  const gated = gateAggregate(counts, { coverage: 0.85, alarm: true, threshold: 0.9 });
  for (const k of Object.keys(counts)) assert.equal(gated[k], null, `${k} is null, never 0`);
  assert.equal(gated.suppressed, true);
  assert.equal(gated.state, 'low_coverage');
  assert.ok(gated.reason.includes('coverage 85% is below the 90% threshold'), gated.reason);
  assert.equal(gated.naming_rule, COVERAGE_NAMING_RULE);
  const gatedUn = gateAggregate(counts, { coverage: null, alarm: null, threshold: 0.9 });
  assert.equal(gatedUn.changes, null);
  assert.equal(gatedUn.state, 'not_measurable');
  assert.ok(/could not be measured/.test(gatedUn.reason), gatedUn.reason);
  // presentBothDays: only the keys in both snapshots
  const a = { day: 'a', rows: [{ k: 'x' }, { k: 'y' }, { k: 'z' }] };
  const b = { day: 'b', rows: [{ k: 'y' }, { k: 'z' }, { k: 'w' }] };
  assert.deepEqual([...presentBothDays(a, b)].sort(), ['y', 'z']);
  assert.equal(presentBothDays(a, { day: 'c', rows: [] }).size, 0);
  assert.equal(presentBothDays(null, b).size, 0);
  // namedModels: which slugs a text names, longest first so a prefix slug cannot hide a longer one
  assert.deepEqual(namedModels('Venice cut gemini-4-carbon input 1.00 -> 0.50', ['gemini-4-carbon', 'gemini-4']), ['gemini-4-carbon']);
  assert.deepEqual(namedModels('nothing named here', ['gemini-4-carbon']), []);
  assert.deepEqual(namedModels('x', []), []);
  // coverageBit: the one-line coverage phrase both the headline and the text share
  assert.ok(coverageBit({ coverage: 0.85, overlap: 85, smaller_day: 100, dropped: 15, threshold: 0.9 }).includes('85%'));
  assert.ok(coverageBit(null).includes('could not be measured'));
});

await test('gohort rule: a row present on one day only is never named, at any coverage', () => {
  // yesterday has old-0 (dropped today), today has new-0 (added today): neither row is in both days,
  // so neither can be a price change or be named, while m-0 is in both and halved
  const prev = mk('2026-12-28', 95, 5, 0, 1);
  const cur = mk('2026-12-29', 95, 0, 5, 0.5);
  const b = dailyBrief({ cur, prev });
  assert.equal(b.low_coverage, false, '95 of 100 matched: 95% coverage');
  assert.equal(b.named_models.includes('old-0'), false, 'a dropped row is never named');
  assert.equal(b.named_models.includes('new-0'), false, 'an added row is never named');
  assert.equal(b.directions_from.some((d) => d.slug === 'old-0' || d.slug === 'new-0'), false, 'no pair is reported for a one-day row');
  assert.ok(b.directions_from.every((d) => /^m-\d+$/.test(d.slug)), 'every pair is on a row present in both days');
  // and the low-coverage path of the same pair names only the row-backed model
  const thin = dailyBrief({ cur: mk('2026-12-29', 85, 0, 15, 0.5), prev: mk('2026-12-28', 85, 15, 0, 1) });
  assert.equal(thin.low_coverage, true);
  assert.deepEqual(thin.named_models, ['m-0']);
  assert.equal(thin.counts.changes, null, 'the day total is gated by the overlap, not by the row');
  assert.equal(thin.nameable_models, 85);
});

await test('gohort rule: a low-coverage day with no row-backed move states the coverage only', () => {
  // 85 shared rows that did not move, 15 gone yesterday and 15 new today: 85% coverage, no move
  const prev = mk('2026-12-28', 85, 15, 0, 1);
  const cur = mk('2026-12-29', 85, 0, 15, 1);
  const b = dailyBrief({ cur, prev });
  assert.equal(b.low_coverage, true);
  assert.equal(b.biggest, null, 'no row-backed move at all');
  assert.deepEqual(b.named_models, [], 'nothing is named');
  assert.ok(/no move on a row present in both days/i.test(b.headline), b.headline);
  assert.ok(b.headline.includes('85%'), b.headline);
  assert.ok(b.text.includes(BRIEF_BOARD_URL));
  assert.ok(b.text.length <= BRIEF_TEXT_MAX);
  assert.equal(/\b(cut|raised|halved|doubled)\b/i.test(`${b.headline} ${b.text}`), false, 'no direction word at all');
  assert.equal(/\b\d+ price changes?\b/i.test(`${b.headline} ${b.text}`), false, 'no day total either');
  assert.equal(b.counts.changes, null);
  assert.deepEqual(checkTextAgainstBrief(b, b.text), { ok: true, problems: [] });
  assert.equal(checkTextAgainstBrief(b, 'Venice cut prices on 40 models').ok, false);
  const svg = statCardSvg('brief', { fetched_at: '2026-12-29T06:00:00.000Z', brief: b }, { at: '2026-12-29T06:00:00.000Z' });
  assert.ok(svg.includes('LOW COVERAGE'));
  assert.ok(svg.includes('no row-backed move'), 'the card says there is no row-backed move');
  assert.ok(!/\bcut \d|\braised \d/.test(svg));
  assert.ok(!/NaN|undefined/.test(svg));
});

await test('diffCoverage: one day missing or empty — coverage null, never 0%, never a 100% claim, never a 0 gap', () => {
  const day = mk('2026-12-29', 10);
  for (const [label, prev, cur] of [
    ['no earlier day', null, day],
    ['no today', day, null],
    ['both missing', null, null],
    ['earlier day has no rows', { day: '2026-12-28', rows: [] }, day],
    ['today has no rows', day, { day: '2026-12-29', rows: [] }],
  ]) {
    const cov = diffCoverage(prev, cur);
    assert.equal(cov.coverage, null, `${label}: coverage is null, not a number`);
    assert.equal(cov.overlap, null, `${label}: no overlap count`);
    assert.equal(cov.alarm, null, `${label}: alarm is null (unknown is not "fine")`);
    assert.notEqual(cov.coverage, 0, `${label}: never 0 for missing data`);
    assert.notEqual(cov.coverage, 1, `${label}: never a 100% claim it cannot back`);
    assert.equal(cov.threshold, 0.9);
    assert.equal(cov.rule, COVERAGE_RULE);
    assert.ok(cov.label.includes('not measurable'), `${label}: the label says it could not be measured`);
    assert.ok(cov.reason, `${label}: and says why`);
  }
  // with a stored pair where today has no rows: the coverage is null, the gap is suppressed, never 0
  const emptyToday = dailyBrief({ cur: { day: '2026-12-29', rows: [] }, prev: day });
  assert.equal(emptyToday.coverage.coverage, null);
  assert.equal(emptyToday.coverage.alarm, null, 'unknown coverage never claims the alarm is off');
  assert.equal(emptyToday.gaps.suppressed, true);
  assert.equal(emptyToday.gaps.models_with_gap, null, 'never a 0 gap');
  assert.equal(emptyToday.gaps.reason, 'no gap: coverage could not be measured for this day pair');
  // suppressGaps passes a measured, non-alarmed block through untouched
  const measured = { models_with_gap: 3, median_gap_pct: 12.5, delta: 1, widest: null, unavailable: undefined };
  assert.equal(suppressGaps(measured, { coverage: 0.95, alarm: false, threshold: 0.9 }), measured, 'a normal day keeps its gap');
  const suppressed = suppressGaps(measured, { coverage: 0.5, alarm: true, threshold: 0.9 });
  assert.equal(suppressed.models_with_gap, null);
  assert.equal(suppressed.median_gap_pct, null);
  assert.equal(suppressed.reason, 'no gap: coverage 50% is below the 90% threshold');
});

await test('coverageHeadline and coverageText: a low-coverage day states the coverage, never a direction word', () => {
  const cov = { coverage: 0.85, overlap: 85, smaller_day: 100, dropped: 15, added: 15, threshold: 0.9, alarm: true };
  const h = coverageHeadline('2026-12-29', cov);
  assert.ok(h.includes('85%') && h.includes('85 of 100') && h.includes('90%'), h);
  assert.equal(/\b(cut|raised|halved|doubled)\b/i.test(h), false);
  const t = coverageText('2026-12-29', cov);
  assert.ok(t.includes('85%') && t.includes('12-29') && t.includes(BRIEF_BOARD_URL), t);
  assert.ok(t.length <= BRIEF_TEXT_MAX, `coverage text ${t.length} <= 250`);
  assert.equal(/\b(cut|raised|halved|doubled)\b/i.test(t), false, 'no direction word');
  // an unmeasurable coverage says so and claims nothing
  const un = { coverage: null, alarm: null, threshold: 0.9, rule: COVERAGE_RULE };
  assert.ok(/could not be measured/i.test(coverageHeadline('2026-12-29', un)));
  assert.ok(/could not be measured/i.test(coverageText('2026-12-29', un)));
  assert.ok(coverageText('2026-12-29', un).length <= BRIEF_TEXT_MAX);
});

await test('worker: /api/daily-brief and /api/changes expose the SAME coverage object for the same two stored days', async () => {
  stubFetch();
  const worker = await freshWorker();
  const { db, yday, dbyday } = seededDb();
  const env = { DB: db };
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  const changes = await call(worker, env, '/api/changes');
  assert.equal(brief.res.status, 200);
  assert.equal(changes.res.status, 200);
  assert.ok(brief.body.coverage, '/api/daily-brief carries a coverage object');
  assert.ok(changes.body.coverage, '/api/changes carries a coverage object');
  // the two routes read the same stored pair (dbyday, yday), so the coverage is the same object
  assert.deepEqual(brief.body.coverage, changes.body.coverage, 'the same coverage object on both routes');
  assert.equal(brief.body.coverage.coverage, 1, 'the seeded pair shares both models: 100% matched');
  assert.equal(brief.body.coverage.overlap, 2);
  assert.equal(brief.body.coverage.smaller_day, 2);
  assert.equal(brief.body.coverage.threshold, 0.9);
  assert.equal(brief.body.coverage.alarm, false);
  assert.equal(brief.body.coverage.dropped, 0);
  assert.equal(brief.body.coverage.added, 0);
  assert.ok(brief.body.coverage.rule.includes('at least 90%'));
  assert.equal(brief.body.low_coverage, false);
  assert.equal(changes.body.low_coverage, false);
  // and the gap it gates: shown, with the dropped-row count beside it
  assert.equal(changes.body.gap.suppressed, false);
  assert.ok(Number.isInteger(changes.body.gap.models_with_gap));
  // the /changes page carries the coverage line
  const page = await call(worker, env, '/changes');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('id="coverage"'), 'the coverage line is on the page');
  assert.ok(page.text.includes('Coverage: 100% (2 of 2 models matched, 0 dropped)'), 'the line prints the numbers');
  assert.ok(page.text.includes('Gap is shown only when at least 90% of the smaller day'), 'and states the rule');
  assert.ok(!page.text.includes('id="low-coverage"'), 'no alarm banner on a full-coverage day');
});

await test('worker: a low-coverage pair alarms on /api/daily-brief, /api/changes and the /changes page, gap null', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const env = { DB: db };
  const today = DAY(0);
  const yday = DAY(1);
  // yesterday 100 models (85 shared + 15 gone), today 100 (85 shared + 15 new): 85% coverage
  const mkRows = (n, extra = 0, fresh = 0, price = 1) => [
    ...Array.from({ length: n }, (_, i) => ({ k: `m${i}`, s: `m-${i}`, v: [price, price * 2], o: [4, 8], a: null, x: null, f: 0 })),
    ...Array.from({ length: extra }, (_, i) => ({ k: `old${i}`, s: `old-${i}`, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 })),
    ...Array.from({ length: fresh }, (_, i) => ({ k: `new${i}`, s: `new-${i}`, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 })),
  ];
  db.rows.set(yday, { day: yday, json: JSON.stringify({ day: yday, fetched_at: `${yday}T05:00:00.000Z`, rows: mkRows(85, 15, 0), diem: null, antseed: null, surplus: null }), created_at: `${yday}T05:00:00.000Z` });
  db.rows.set(today, { day: today, json: JSON.stringify({ day: today, fetched_at: `${today}T05:00:00.000Z`, rows: mkRows(85, 0, 15, 0.5), diem: null, antseed: null, surplus: null }), created_at: `${today}T05:00:00.000Z` });
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  const changes = await call(worker, env, '/api/changes');
  assert.equal(brief.res.status, 200);
  assert.equal(changes.res.status, 200);
  assert.deepEqual(brief.body.coverage, changes.body.coverage, 'same coverage object on both routes');
  for (const cov of [brief.body.coverage, changes.body.coverage]) {
    assert.equal(cov.coverage, 0.85);
    assert.equal(cov.overlap, 85);
    assert.equal(cov.smaller_day, 100);
    assert.equal(cov.alarm, true);
    assert.equal(cov.dropped, 15);
    assert.equal(cov.added, 15);
  }
  // the gap is suppressed on both: null, never 0
  assert.equal(brief.body.gaps.models_with_gap, null, 'brief gap count null');
  assert.equal(brief.body.gaps.suppressed, true);
  assert.equal(changes.body.gap.models_with_gap, null, 'changes gap count null');
  assert.equal(changes.body.gap.suppressed, true);
  assert.equal(changes.body.gap.reason, 'no gap: coverage 85% is below the 90% threshold');
  // v16 (gohort's rule): the two gates are on the payload of both routes
  for (const body of [brief.body, changes.body]) {
    assert.equal(body.gates.per_row, 'always', 'per-row naming is always on');
    assert.equal(body.gates.aggregate, false, 'the aggregate is gated off below 90%');
    assert.equal(body.gates.state, 'low_coverage');
    assert.equal(body.gates.naming_rule, COVERAGE_NAMING_RULE);
  }
  // the day TOTAL is suppressed on both: null, never 0
  assert.equal(brief.body.counts.changes, null, 'brief day total null');
  assert.equal(brief.body.counts.models, null);
  assert.equal(brief.body.counts.suppressed, true);
  assert.equal(changes.body.counts.changes, null, 'changes day total null');
  assert.equal(changes.body.counts.rose, null);
  assert.equal(changes.body.counts.suppressed, true);
  // the row-backed move is still named (m-0 is in both stored days), no day total, no gap
  assert.equal(brief.body.low_coverage, true);
  assert.deepEqual(brief.body.named_models, ['m-0'], 'only the row-backed model is named');
  assert.ok(brief.body.text.includes('85%'), brief.body.text);
  assert.ok(brief.body.text.includes('m-0'), brief.body.text);
  assert.equal(/\b\d+ price changes?\b/i.test(brief.body.text), false, brief.body.text);
  assert.equal(/\bgaps?\b/i.test(brief.body.text), false, brief.body.text);
  assert.deepEqual(brief.body.post.direction_words, ['halved'], 'a low-coverage post carries only the row-backed word');
  assert.equal(brief.body.post.day_total, null, 'no day total is posted on a low-coverage day');
  assert.equal(brief.body.post.low_coverage, true);
  assert.equal(brief.body.post.checked, true, 'its own coverage text still passes the check');
  // the /changes page shows the low-coverage banner and the coverage line, and no gap number;
  // the row-backed moves stay listed (each is a model present in both stored days)
  const page = await call(worker, env, '/changes');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('id="low-coverage"'), 'the low-coverage banner is on the page');
  assert.ok(page.text.includes('low coverage'), 'and names it');
  assert.ok(page.text.includes('Coverage: 85% (85 of 100 models matched, 15 dropped)'), 'the coverage line prints the numbers');
  assert.ok(page.text.includes('no gap: coverage 85% is below the 90% threshold'), 'the gap is named as suppressed, not 0');
  assert.ok(page.text.includes('day total not reported'), 'the day total is named as not reported');
  assert.ok(page.text.includes('id="changes-table"'), 'the row-backed moves are still listed');
  assert.ok(!/Gap: \d/.test(page.text), 'no gap count is printed');
  assert.ok(!/NaN|undefined/.test(page.text));
  // the brief card draws the low-coverage state, the row-backed move, and no gap count
  const svg = await call(worker, env, '/card/brief.svg?fresh=1');
  assert.equal(svg.res.status, 200);
  assert.ok(svg.text.includes('LOW COVERAGE'), 'the card says low coverage');
  assert.ok(svg.text.includes('m-0'), 'and names the row-backed model');
  assert.ok(svg.text.includes('NO DAY TOTAL'), 'and that the day total is not reported');
  assert.ok(!/gaps on/.test(svg.text), 'no gap count drawn');
  assert.ok(!/NaN|undefined/.test(svg.text));
  // the MCP price_changes tool carries the same coverage object, the gates and the suppressed gap
  const mcp = await call(worker, env, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'price_changes', arguments: {} } }) });
  const payload = JSON.parse(mcp.text);
  const tool = payload.result ?? payload;
  const data = tool.structuredContent ?? JSON.parse(tool.content?.[0]?.text ?? '{}');
  assert.deepEqual(data.coverage, changes.body.coverage, 'the MCP tool carries the same coverage object');
  assert.equal(data.low_coverage, true);
  assert.equal(data.gates.aggregate, false, 'the MCP payload carries the gates');
  assert.equal(data.counts.changes, null, 'the day total is null through MCP too');
  assert.equal(data.changes_count, null, 'and changes_count is null, never the partial total');
  assert.ok(data.changes.length > 0, 'the row-backed moves are still listed');
  assert.equal(data.changes.every((c) => /^m-\d+$/.test(c.slug)), true, 'every listed change is a row present in both days');
  assert.equal(data.gap.models_with_gap, null);
  assert.equal(data.gap.suppressed, true);
});

// ── v21 (#5240, Horizon Pulse): what "spot": true means, stated right beside the blend/gap note ──
await test('v21 spot_note: the brief defines spot next to the gap/blend note, and every spot mover is explained by it', async () => {
  // the note is one exported constant (worker/lib.js SPOT_NOTE) so the JSON, the card, the page and
  // the MCP tool can never say different things
  const { SPOT_NOTE } = await import('../worker/lib.js');
  assert.equal(typeof SPOT_NOTE, 'string');
  assert.ok(/^spot = /.test(SPOT_NOTE), 'starts with "spot = "');
  assert.ok(/Surplus Intelligence/.test(SPOT_NOTE) && /\/api\/markets/.test(SPOT_NOTE), 'names the venue and the endpoint');
  assert.ok(/varies per offer/.test(SPOT_NOTE), 'says it varies per offer');
  assert.ok(/not a posted list price/.test(SPOT_NOTE), 'says it is not a posted list price');
  assert.ok(/non-spot row is a posted list price/.test(SPOT_NOTE), 'says what a non-spot row is');
  assert.ok(/public price list/.test(SPOT_NOTE), 'names where a posted list price comes from');
  assert.equal(SPOT_NOTE, SPOT_NOTE.trim(), 'one line, no trailing space');

  // the pure brief: spot_note on the payload and inside the gaps block (next to the gap/blend note)
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.equal(b.spot_note, SPOT_NOTE, 'the brief carries spot_note');
  assert.equal(b.gaps.spot_note, SPOT_NOTE, 'and gaps.spot_note sits beside gaps.note (the blend/gap rule)');
  assert.ok(/a gap = blended/.test(b.gaps.note), 'the gap note is still the blend/gap rule');
  assert.notEqual(b.gaps.note, b.gaps.spot_note, 'the two notes are distinct');
  // v57: CUR/PREV move the surplus SPOT ask 0.004 -> 0.002. A spot ask is not a posted list price, so
  // it is never a brief change: it is reported apart in spot_moves (flagged spot: true) and the note
  // explains it, while top_movers carries posted-list moves only.
  const spotInTop = b.top_movers.filter((m) => m.spot === true);
  assert.equal(spotInTop.length, 0, 'v57: no spot mover in top_movers');
  assert.equal(b.spot_moves.changes, 1, 'the fixture has one spot move, reported apart');
  assert.equal(b.spot_moves.biggest.spot, true, 'the spot move is flagged spot in spot_moves');
  assert.equal(b.spot_moves.biggest.source, 'surplus', 'only a surplus move is flagged spot');
  assert.equal(b.spot_moves.note, BRIEF_SPOT_MOVES_NOTE, 'spot_moves says what a spot price is');
  for (const m of b.top_movers) assert.notEqual(m.source, 'surplus', 'a spot ask is never a posted-list move');
  // a day with no surplus move at all still carries the definition (the note is not conditional)
  const noSpot = dailyBrief({
    cur: { day: '2026-12-29', rows: [{ k: 'x', s: 'x', v: [2, 4], o: null, a: null, x: null }] },
    prev: { day: '2026-12-28', rows: [{ k: 'x', s: 'x', v: [1, 2], o: null, a: null, x: null }] },
  });
  assert.equal(noSpot.spot_note, SPOT_NOTE, 'spot_note is on every brief, spot move or not');
  assert.equal(noSpot.top_movers.some((m) => m.spot === true), false, 'no spot move in that fixture');
  assert.equal(noSpot.gaps.spot_note, SPOT_NOTE);
});

await test('v21 spot_note: /api/daily-brief, /api/changes, /api/movers and the MCP price_changes tool all carry the same definition', async () => {
  stubFetch();
  const { SPOT_NOTE } = await import('../worker/lib.js');
  const worker = await freshWorker();
  const { db } = seededDb();
  const env = { DB: db };
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(brief.res.status, 200);
  assert.equal(brief.body.spot_note, SPOT_NOTE, '/api/daily-brief carries spot_note');
  assert.equal(brief.body.gaps.spot_note, SPOT_NOTE, 'next to the blend/gap note inside gaps');
  // the seeded pair moves the surplus spot ask 0.004 -> 0.002 as well as the venice input: v57 keeps
  // the spot move apart in spot_moves (flagged spot), so top_movers carries the venice move only
  assert.equal(brief.body.top_movers.some((m) => m.spot === true), false, 'no spot move in top_movers');
  assert.ok(brief.body.spot_moves.biggest && brief.body.spot_moves.biggest.spot === true && brief.body.spot_moves.biggest.source === 'surplus', 'the spot move is in spot_moves, flagged spot');
  const veniceMove = brief.body.top_movers.find((m) => m.source === 'venice');
  assert.ok(veniceMove && veniceMove.spot === undefined, 'a non-spot mover carries no spot flag');
  // /api/changes: the same sentence on the response
  const changes = await call(worker, env, '/api/changes');
  assert.equal(changes.res.status, 200);
  assert.equal(changes.body.spot_note, SPOT_NOTE, '/api/changes carries spot_note');
  // /api/movers: the same sentence
  const movers = await call(worker, env, '/api/movers');
  assert.equal(movers.res.status, 200);
  assert.equal(movers.body.spot_note, SPOT_NOTE, '/api/movers carries spot_note');
  // the MCP price_changes tool: the same sentence, and every change row keeps its spot flag
  const mcp = await call(worker, env, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'price_changes', arguments: {} } }) });
  const payload = JSON.parse(mcp.text);
  const tool = payload.result ?? payload;
  const data = tool.structuredContent ?? JSON.parse(tool.content?.[0]?.text ?? '{}');
  assert.equal(data.spot_note, SPOT_NOTE, 'the MCP price_changes result carries spot_note');
  assert.ok(Array.isArray(data.changes) && data.changes.length >= 1);
  for (const c of data.changes) assert.equal(typeof c.spot, 'boolean', 'every change row carries spot: true|false');
  assert.ok(data.changes.some((c) => c.spot === true), 'the surplus spot change is flagged true');
  // the tool description states the definition too (a client that reads tools/list sees it)
  const list = await call(worker, env, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const listed = (JSON.parse(list.text)?.result?.tools ?? []).find((t) => t.name === 'price_changes');
  assert.ok(/spot_note/.test(listed.description) && /varies per offer/.test(listed.description), 'price_changes description names spot_note');
});

await test('v21 spot_note: every other JSON surface that carries a `spot` flag carries the same definition (REST + MCP get_model_price / cheapest_models)', async () => {
  stubFetch();
  const { SPOT_NOTE } = await import('../worker/lib.js');
  const worker = await freshWorker();
  const { db } = seededDb();
  const env = { DB: db };
  // REST payloads whose rows/entries can carry `spot: true|false`
  for (const p of ['/api/prices', '/api/model?slug=gemini-4-carbon', '/api/cheapest', '/api/gaps', '/api/alerts', '/api/stats', '/api/board', '/api/watchlist?slugs=gemini-4-carbon']) {
    const r = await call(worker, env, p);
    assert.equal(r.res.status, 200, `${p} answers 200`);
    assert.equal(r.body.spot_note, SPOT_NOTE, `${p} carries spot_note`);
  }
  // the board's surplus block: the read-status note is `spot_read_note`, never `spot_note` (one name,
  // one meaning: spot_note is the definition everywhere)
  const prices = await call(worker, env, '/api/prices');
  assert.equal(prices.body.surplus.spot_note, undefined, 'surplus.spot_note is gone — spot_note means the definition only');
  assert.ok('spot_read_note' in prices.body.surplus, 'the split-read note is kept as surplus.spot_read_note');
  assert.equal(typeof prices.body.rows[0].cheapest.spot, 'boolean', 'a cheapest side still carries its spot flag');
  // the two MCP tools that share the shape (a `spot: true` on cheapest_including_spot / a ranked model)
  for (const [name, args, expected] of [
    ['get_model_price', { model: 'gemini-4-carbon' }, (d) => d.fetched_at],
    ['cheapest_models', { n: 2 }, (d) => d.models],
  ]) {
    const mcp = await call(worker, env, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const payload = JSON.parse(mcp.text);
    const tool = payload.result ?? payload;
    const data = tool.structuredContent ?? JSON.parse(tool.content?.[0]?.text ?? '{}');
    assert.equal(data.spot_note, SPOT_NOTE, `MCP ${name} carries spot_note`);
    assert.ok(expected(data), `MCP ${name} still returns its payload`);
  }
  const list = await call(worker, env, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const tools = JSON.parse(list.text)?.result?.tools ?? [];
  for (const name of ['get_model_price', 'cheapest_models']) {
    const t = tools.find((x) => x.name === name);
    assert.ok(/spot_note/.test(t.description) && /varies per offer/.test(t.description), `${name} description names spot_note`);
  }
});

await test('v21 definitions: the brief defines every field a stranger cannot parse, spot included', async () => {
  stubFetch();
  const { SPOT_NOTE } = await import('../worker/lib.js');
  const { BRIEF_DEFINITIONS } = await import('../worker/brief.js');
  assert.equal(typeof BRIEF_DEFINITIONS, 'object');
  assert.equal(BRIEF_DEFINITIONS.spot, SPOT_NOTE, 'the spot definition is inside definitions too');
  // every field a move entry / the payload carries has a plain-words definition
  for (const k of ['spot', 'source', 'field', 'from', 'to', 'delta', 'pct', 'dir', 'word', 'direction', 'halved', 'doubled', 'changes', 'skipped', 'by_venue', 'gaps', 'dominant', 'named_models', 'nameable_models', 'directions_from', 'diff_checked']) {
    assert.ok(typeof BRIEF_DEFINITIONS[k] === 'string' && BRIEF_DEFINITIONS[k].length > 8, `definitions.${k} is a plain sentence`);
  }
  const b = dailyBrief({ cur: CUR, prev: PREV });
  assert.deepEqual(b.definitions, BRIEF_DEFINITIONS, 'the pure brief carries definitions');
  const worker = await freshWorker();
  const { db } = seededDb();
  const env = { DB: db };
  const brief = await call(worker, env, '/api/daily-brief?fresh=1');
  assert.equal(brief.res.status, 200);
  assert.equal(brief.body.definitions.spot, SPOT_NOTE, '/api/daily-brief carries definitions on the wire');
  assert.ok(!/NaN|undefined/.test(JSON.stringify(brief.body.definitions)));
});

await test('v21 spot_note: the brief card, the /changes page and the landing page brief print the spot definition where spot is shown', async () => {
  stubFetch();
  const { SPOT_NOTE } = await import('../worker/lib.js');
  const { cardDrawList, statCardSvg } = await import('../worker/cards.js');
  const { measureWidth } = await import('../worker/draw.js');
  const worker = await freshWorker();
  const { db } = seededDb();
  const env = { DB: db };
  // ── the card: a day whose biggest move IS a spot ask draws the definition under the move ──
  // (the seeded pair's biggest move is venice; this fixture halves the surplus spot ask only)
  // v57: a brief no longer counts a spot ask as a move, so the card's spot branch is exercised with
  // the spot move the brief reports apart (spot_moves.biggest, flagged spot: true) drawn as the day's
  // biggest — the same numbers, never invented.
  const spotBase = dailyBrief({
    cur: { day: '2026-12-29', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [1, 2], o: [4, 20], a: null, x: [0.002, 0.02], f: 0 }] },
    prev: { day: '2026-12-28', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [1, 2], o: [4, 20], a: null, x: [0.004, 0.02], f: 0 }] },
  });
  const spotBrief = { ...spotBase, biggest: spotBase.spot_moves.biggest, top_movers: [spotBase.spot_moves.biggest], counts: { ...spotBase.counts, changes: 1, cut: 1, halved: 1, models: 1 } };
  assert.equal(spotBrief.biggest.spot, true, 'fixture: the biggest move is the spot ask the brief reports apart');
  const at = '2026-12-29T06:00:00Z';
  const list = cardDrawList('brief', { fetched_at: at, brief: spotBrief }, { at });
  const texts = list.items.filter((i) => i.t === 'text').map((i) => i.text);
  const joined = texts.join(' ');
  assert.ok(joined.includes('surplus spot input'), 'the card labels the move surplus spot');
  // wrapText drops a trailing ';' at a line break, so compare the drawn words with separators folded
  const flat = (t) => t.replace(/[;]/g, ' ').replace(/\s+/g, ' ').trim();
  assert.ok(flat(joined).includes(flat(SPOT_NOTE)), `the card draws the whole spot note: ${joined}`);
  const spotIdx = joined.indexOf('spot = the live Surplus');
  assert.ok(spotIdx >= 0 && !joined.slice(spotIdx, spotIdx + 260).includes('...'), 'the spot note is drawn whole, not cut with ...');
  // every line of the note is a real line on the card, under the move it explains (no line runs off the card).
  // Text is measured by its anchor, the way it is drawn: end-anchored labels (the "automato" mark, the
  // date) end at x, so their left edge is x - width, never x + width.
  const rightEdge = (it) => {
    const w = measureWidth(it.text, it.size, { weight: it.weight ?? 400, spacing: it.spacing ?? 0 });
    return it.anchor === 'end' ? it.x : it.anchor === 'middle' ? it.x + w / 2 : it.x + w;
  };
  for (const it of list.items) if (it.t === 'text') assert.ok(rightEdge(it) <= 1150.01, `card text fits: ${it.text} ends at ${rightEdge(it).toFixed(1)}`);
  // the spot note lines are 13px text inside the right panel (x=640), so they must also end inside 1144
  const noteLines = list.items.filter((it) => it.t === 'text' && it.x === 640 && it.size === 13 && it.text.length > 0 && SPOT_NOTE.includes(it.text.split(' ').slice(0, 3).join(' ')));
  assert.ok(noteLines.length >= 2, `the note is drawn as wrapped lines: ${noteLines.length}`);
  for (const it of noteLines) assert.ok(rightEdge(it) <= 1144.01, `spot note line fits: ${it.text}`);
  const svgSpot = statCardSvg('brief', { fetched_at: at, brief: spotBrief }, { at });
  assert.ok(!/NaN|undefined/.test(svgSpot));
  // a day whose biggest move is NOT a spot ask: no spot label, no spot note (the note is shown where spot is shown)
  const noSpotBrief = dailyBrief({
    cur: { day: '2026-12-29', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: [4, 20], a: null, x: null, f: 0 }] },
    prev: { day: '2026-12-28', rows: [{ k: 'g', s: 'gemini-4-carbon', v: [0.45, 25], o: [4, 20], a: null, x: null, f: 0 }] },
  });
  assert.notEqual(noSpotBrief.biggest.spot, true);
  const noSpotText = cardDrawList('brief', { fetched_at: at, brief: noSpotBrief }, { at }).items.filter((i) => i.t === 'text').map((i) => i.text).join(' ');
  assert.ok(!noSpotText.includes('spot = the live Surplus'), 'no spot note when the move shown is not a spot ask');
  // a low-coverage day whose one row-backed move is a spot ask draws the note too
  const mk = (n, extra, fresh, x) => [
    ...Array.from({ length: n }, (_, i) => ({ k: 'm' + i, s: 'm-' + i, v: [1, 2], o: [4, 8], a: null, x: i === 0 ? x : null, f: 0 })),
    ...Array.from({ length: extra }, (_, i) => ({ k: 'old' + i, s: 'old-' + i, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 })),
    ...Array.from({ length: fresh }, (_, i) => ({ k: 'new' + i, s: 'new-' + i, v: [1, 2], o: [1, 2], a: null, x: null, f: 0 })),
  ];
  const lowBase = dailyBrief({ cur: { day: '2026-12-29', rows: mk(85, 0, 15, [0.002, 0.02]) }, prev: { day: '2026-12-28', rows: mk(85, 15, 0, [0.004, 0.02]) } });
  const lowSpot = { ...lowBase, biggest: lowBase.spot_moves.biggest };
  assert.equal(lowSpot.low_coverage, true);
  assert.equal(lowSpot.biggest.spot, true, 'fixture: the row-backed move is the spot ask the brief reports apart');
  const lowText = cardDrawList('brief', { fetched_at: at, brief: lowSpot }, { at }).items.filter((i) => i.t === 'text').map((i) => i.text).join(' ');
  assert.ok(lowText.includes('LOW COVERAGE') && lowText.includes('NO DAY TOTAL'), 'the low-coverage card still draws its own panels');
  assert.ok(lowText.includes('spot = the live Surplus Intelligence best ask'), 'and the spot note under the spot move');
  assert.ok(lowText.includes('public price list'), 'whole, not cut');
  // ── the /changes page: the seeded pair has a surplus spot change, so the page prints the note ──
  const page = await call(worker, env, '/changes');
  assert.equal(page.res.status, 200);
  assert.ok(page.text.includes('id="spot-note"'), 'the /changes page prints the spot note');
  // the page is HTML, so the note is escaped there (venue&#39;s) — compare what a reader sees
  const unesc = (t) => t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  assert.ok(unesc(page.text).includes(SPOT_NOTE), 'with the shared sentence');
  // the note is printed HTML-escaped (xesc), never injected raw — compare against the escaped SPOT_NOTE
  const escNote = SPOT_NOTE.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  assert.ok(page.text.includes(`id="spot-note">${escNote}</p>`), 'the note is escaped for HTML, never injected raw');
  assert.ok(!/NaN|undefined/.test(page.text));
  // the /changes page of a day with no spot change does not print the note
  const db2 = fakeD1();
  const yday = DAY(1);
  const dbyday = DAY(2);
  const rows = (v) => [{ k: 'g', s: 'gemini-4-carbon', v, o: [4, 20], a: null, x: null, f: 0 }, { k: 'f', s: 'filler', v: [1, 2], o: [1, 2], a: null, x: null, f: 0 }];
  db2.rows.set(dbyday, { day: dbyday, json: JSON.stringify({ day: dbyday, rows: rows([0.45, 25]) }), created_at: dbyday + 'T05:00:00.000Z' });
  db2.rows.set(yday, { day: yday, json: JSON.stringify({ day: yday, rows: rows([0.225, 25]) }), created_at: yday + 'T05:00:00.000Z' });
  const w2 = await freshWorker();
  const pageNoSpot = await call(w2, { DB: db2 }, '/changes');
  assert.equal(pageNoSpot.res.status, 200);
  assert.ok(!pageNoSpot.text.includes('id="spot-note"'), 'no spot note on a day with no spot change');
  // ── the landing page brief: the seeded top movers include a spot move, so the panel prints the note once ──
  const landing = await call(worker, env, '/?fresh=1');
  assert.equal(landing.res.status, 200);
  const panel = landing.text.slice(landing.text.indexOf('id="brief"'), landing.text.indexOf('id="links"'));
  assert.ok(panel.includes('id="spot-note"'), 'the landing brief panel prints the spot note');
  assert.ok(panel.includes(escNote), 'with the shared sentence (HTML-escaped)');
  assert.ok(!panel.includes('<span class="pill warn">spot</span>'), 'v57: the posted-list movers table carries no spot row');
  assert.ok(/Surplus spot move/.test(panel) && panel.includes('not counted in the brief'), 'the panel reports the spot move apart and says it is not counted');
  // the page that has no spot move does not print the note
  const landingNoSpot = await call(w2, { DB: db2 }, '/?fresh=1');
  assert.equal(landingNoSpot.res.status, 200);
  const panelNoSpot = landingNoSpot.text.slice(landingNoSpot.text.indexOf('id="brief"'), landingNoSpot.text.indexOf('id="links"'));
  assert.ok(!panelNoSpot.includes('id="spot-note"'), 'no spot note on a brief with no spot mover');
});

console.log(`\n${passed} brief tests passed${failed ? ` (${failed} failed)` : ''}`);
if (failed) process.exitCode = 1;
