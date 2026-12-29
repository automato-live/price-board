// node test/brief.test.mjs — v15: the self-writing daily brief (GET /api/daily-brief, /card/brief.*).
//
// Pure unit tests for the direction logic and the headline/text builder, then worker tests for the
// route (two stored days, a single stored day, an unreadable D1, ?fresh=1, the cache), the brief
// card (SVG + PNG, honest "no data yet") and the docs/404 list. The rule the whole file exists to
// hold: every direction word comes from the old -> new pair printed beside it, and a test asserts
// they match, so a post built from the brief can never say "doubled" for a price that halved.

import assert from 'node:assert/strict';

import {
  moveDirection, briefChanges, dailyBrief, briefHeadline, briefText, fmtPrice, snapshotPairs,
  checkTextAgainstBrief, snapshotGaps, briefGaps, moveWord,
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
const PREV = {
  day: '2026-12-28',
  fetched_at: '2026-12-28T05:00:00.000Z',
  rows: [
    { k: 'gemini4carbon', s: 'gemini-4-carbon', v: [0.45, 25], o: [4, 20], a: null, x: [0.004, 0.02], f: 0 },
    { k: 'glm53', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.25, 0.6], x: null, f: 0 },
    { k: 'samemodel', s: 'same-model', v: [1, 2], o: [1, 2], a: null, x: null, f: 0 },
    { k: 'goneModel', s: 'old-model', v: [1, 2], o: null, a: null, x: null, f: 0 },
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
  // gemini-4-carbon: venice input 0.45 -> 0.225 (halved), surplus input 0.004 -> 0.002 (halved)
  // glm-5-3: antseed input 0.25 -> 0.5 (doubled)
  // same-model: unchanged; old-model: removed; new-model: added; every other source pair is missing
  assert.equal(changes.length, 3, 'exactly three price moves');
  const vc = changes.find((c) => c.slug === 'gemini-4-carbon' && c.source === 'venice' && c.field === 'input');
  assert.ok(vc, 'venice carbon input is a change');
  assert.equal(vc.from, 0.45);
  assert.equal(vc.to, 0.225);
  assert.equal(vc.word, 'cut');
  assert.equal(vc.direction, 'halved');
  assert.equal(vc.dir, 'down');
  const sp = changes.find((c) => c.source === 'surplus');
  assert.ok(sp && sp.slug === 'gemini-4-carbon' && sp.spot === true, 'a surplus spot move is flagged spot');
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
  assert.deepEqual(b.counts, { changes: 3, models: 2, cut: 2, raised: 1, halved: 2, doubled: 1 });
  assert.deepEqual(b.by_venue, { venice: 1, openrouter: 0, antseed: 1, surplus: 1 });
  assert.deepEqual(b.compared_sources, ['venice', 'openrouter', 'antseed', 'surplus']);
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
  assert.equal(b.directions_from.length, 3);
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
  assert.ok(b.text.includes('3 price changes across 2 models'), 'the counts are the diff counts');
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
  assert.equal(b.top_movers.length, 3, 'all three moves, under the cap of five');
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
  const snap = { day: '2026-12-29', rows: [
    { k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: [4, 20], a: null, x: [0.002, 0.02], f: 0 },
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
    { k: 'g', s: 'gemini-4-carbon', v: [0.225, 25], o: [4, 20], a: null, x: [0.002, 0.02], f: 0 },
    { k: 'l', s: 'glm-5-3', v: [1.75, 5.5], o: [1.75, 5.5], a: [0.5, 0.6], x: null, f: 0 },
  ] };
  const prev = { day: '2026-12-28', rows: [
    { k: 'g', s: 'gemini-4-carbon', v: [0.45, 25], o: [4, 20], a: null, x: [0.004, 0.02], f: 0 },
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
  // the stored pair halved gemini-4-carbon venice input 0.45 -> 0.225 and moved the surplus spot ask 0.004 -> 0.002
  assert.equal(body.diff_checked, true);
  assert.ok(body.counts.changes >= 2, `at least the two stored moves (${body.counts.changes})`);
  assert.equal(body.counts.cut >= 2, true, 'both stored moves are cuts');
  assert.equal(body.counts.halved >= 2, true, 'both are halved');
  assert.equal(body.counts.raised, 0, 'nothing rose in the stored pair');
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
  assert.ok(body.by_venue.venice >= 1 && body.by_venue.surplus >= 1);
  assert.equal(body.board_url, BRIEF_BOARD_URL);
  // the route reads the stored snapshots and nothing else: it did not snapshot today and did not
  // fetch a price list, so the two seeded days are the only inputs
  assert.deepEqual(body.snapshot_days, [dbyday, yday], 'only the two stored days, no live read and no write');
  assert.equal(db.rows.size, 2, 'the brief route wrote no snapshot of its own');
  assert.equal(body.counts.changes, 2, 'exactly the two stored moves: venice input and the surplus spot input');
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

console.log(`\n${passed} brief tests passed${failed ? ` (${failed} failed)` : ''}`);
if (failed) process.exitCode = 1;
