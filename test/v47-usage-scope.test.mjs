// v47: the scope of the MCP tool-call counts in GET /api/usage (task: the 2027-01-01 inconsistency).
//
// The report: the day row for 2027-01-01 said "mcp_tool_calls": 7 while the mcp_tool_calls block
// (read by the scoreboard) said total 45 for what looked like the same day. Both numbers come from
// the same table (request_log, path_group 'mcp_tool') — but from two different windows:
//   days[].mcp_tool_calls   -> ONE UTC day (GROUP BY day, path_group)
//   mcp_tool_calls.total    -> the WHOLE 14-day window (the toolRows query: day >= from AND day <= today)
// Nothing was double counted and no cache was stale: the block's total is window-wide, and the
// payload's day header made it read like today's. v47 makes that impossible to misread:
//   - mcp_tool_calls.scope = 'window', window_days / window_from / window_to, note;
//   - mcp_tool_calls.today = { day, total, by_tool } — ONE UTC day, from the SAME day rows the day
//     row uses, so mcp_tool_calls.today.total === days[today].mcp_tool_calls === today.mcp_tool_calls;
//   - today.mcp_tool_calls = the day row's count (one UTC day);
//   - mcp_tool_calls.total is bounded by the day rows (sum(days[].mcp_tool_calls) === total) and
//     tools_total is the sum of the listed (top 20) tools; every existing key keeps its meaning.
//
// These tests pin: the two fields agree on the same day; the window total is the sum of the day
// rows; a window total that differs from today's is labelled as a window; the /api/usage route
// serves 200 with both fields agreeing, and stays small.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  summarizeUsage, usageDayWindow, USAGE_NOTE, MCP_TOOL_CALLS_SCOPE, MCP_TOOL_CALLS_NOTE,
} from '../worker/usage.js';
import { fakeD1, stubFetch } from './verify-fixtures.mjs';

let passed = 0;
let failed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}\n     ${e?.stack ?? e}`); process.exitCode = 1; }
};

// The 2027-01-01 shape: the day row says 7, the window (12-30..01-01) says 45.
const TODAY = '2027-01-01';
const WINDOW_ROWS = {
  dayRows: [
    { day: '2026-12-30', path_group: 'mcp_tool', hits: 10 },
    { day: '2026-12-31', path_group: 'mcp_tool', hits: 28 },
    { day: TODAY, path_group: 'mcp_tool', hits: 7 },
    { day: TODAY, path_group: 'mcp', hits: 9 },
    { day: TODAY, path_group: 'api', hits: 40 },
  ],
  // the whole-window per-tool list sums to 45, the same as the three day rows
  toolRows: [
    { tool: 'get_model_price', hits: 22, last_day: TODAY },
    { tool: 'cheapest_models', hits: 13, last_day: TODAY },
    { tool: 'diem', hits: 5, last_day: TODAY },
    { tool: 'price_history', hits: 2, last_day: TODAY },
    { tool: 'daily_finding', hits: 1, last_day: TODAY },
    { tool: 'price_changes', hits: 1, last_day: '2026-12-31' },
    { tool: 'inference_index', hits: 1, last_day: '2026-12-30' },
  ],
  // today only: 4 + 2 + 1 = 7, the day row's number
  todayToolRows: [
    { tool: 'get_model_price', hits: 4 },
    { tool: 'cheapest_models', hits: 2 },
    { tool: 'diem', hits: 1 },
  ],
};

await test('v47: the day row, today.mcp_tool_calls and mcp_tool_calls.today.total are the SAME number for the same day', () => {
  const s = summarizeUsage(WINDOW_ROWS, { today: TODAY, days: usageDayWindow(TODAY, 14) });
  const dayRow = s.days.find((d) => d.day === TODAY);
  assert.equal(dayRow.mcp_tool_calls, 7, 'the day row is one UTC day (unchanged)');
  assert.equal(s.today.day, TODAY);
  assert.equal(s.today.mcp_tool_calls, 7, 'today.mcp_tool_calls is the same per-day count');
  assert.equal(s.mcp_tool_calls.today.day, TODAY);
  assert.equal(s.mcp_tool_calls.today.total, 7, 'mcp_tool_calls.today.total is the same per-day count');
  assert.equal(s.mcp_tool_calls.today.total, dayRow.mcp_tool_calls);
  assert.equal(s.mcp_tool_calls.today.total, s.today.mcp_tool_calls);
  // and today's by-tool list adds up to that day's total — never to the window total
  assert.deepEqual(s.mcp_tool_calls.today.by_tool, [
    { tool: 'get_model_price', calls: 4 },
    { tool: 'cheapest_models', calls: 2 },
    { tool: 'diem', calls: 1 },
  ]);
  assert.equal(s.mcp_tool_calls.today.by_tool.reduce((a, t) => a + t.calls, 0), s.mcp_tool_calls.today.total);
});

await test('v47: the block total is the 14-day WINDOW and is labelled so, equal to the sum of the day rows', () => {
  const s = summarizeUsage(WINDOW_ROWS, { today: TODAY, days: usageDayWindow(TODAY, 14) });
  const m = s.mcp_tool_calls;
  assert.equal(m.total, 45, 'the block total is the window total (10 + 28 + 7), not one day');
  assert.equal(m.scope, 'window');
  assert.equal(m.scope, MCP_TOOL_CALLS_SCOPE);
  assert.equal(m.window_days, 14);
  assert.equal(m.window_from, '2026-12-19');
  assert.equal(m.window_to, TODAY);
  assert.equal(m.day, TODAY, 'the payload day is still named, beside the window bounds');
  assert.equal(s.days.reduce((a, d) => a + d.mcp_tool_calls, 0), m.total, 'sum(days[].mcp_tool_calls) === mcp_tool_calls.total');
  assert.equal(m.tools_total, 45);
  assert.equal(m.tools.reduce((a, t) => a + t.calls, 0), m.tools_total);
  assert.equal(m.tools.length, 7);
  assert.ok(typeof m.note === 'string' && m.note.includes('window') && m.note.includes('today'));
  // the window total and today's total are different on this fixture, and that is the point
  assert.notEqual(m.total, m.today.total);
  // calls.total follows the same window total, so dependent + independent + unknown still = total
  assert.equal(m.calls.total, 45);
  assert.equal(m.calls.dependent + m.calls.independent + m.calls.unknown, m.calls.total);
});

await test('v47: the day rows bound the window total when the tool list is capped (top 20 names)', () => {
  const today = '2027-01-01';
  const dayRows = [
    { day: today, path_group: 'mcp_tool', hits: 18 },
    { day: '2026-12-31', path_group: 'mcp_tool', hits: 12 },
  ];
  // only the top 20 tool names are listed by the route; say the listed ones sum to 12 of the 30
  const toolRows = Array.from({ length: 20 }, (_, i) => ({ tool: `t${i}`, hits: 1, last_day: today }));
  const s = summarizeUsage({ dayRows, toolRows, todayToolRows: [] }, { today, days: usageDayWindow(today, 14) });
  assert.equal(s.mcp_tool_calls.total, 30, 'the day rows (the canonical per-day count) bound the window total');
  assert.equal(s.mcp_tool_calls.tools_total, 20, 'tools_total is the calls the listed tool names cover');
  assert.ok(s.mcp_tool_calls.tools_total <= s.mcp_tool_calls.total);
  assert.equal(s.mcp_tool_calls.today.total, 18);
  assert.equal(s.mcp_tool_calls.calls.total, 30);
});

await test('v47: no per-day tool rows -> today.by_tool is null (never a made-up empty list); a toolRows-only fixture keeps its old total', () => {
  const s = summarizeUsage({ dayRows: [{ day: TODAY, path_group: 'mcp_tool', hits: 7 }], toolRows: [{ tool: 'diem', hits: 7, last_day: TODAY }] }, { today: TODAY, days: usageDayWindow(TODAY, 14) });
  assert.equal(s.mcp_tool_calls.today.total, 7);
  assert.equal(s.mcp_tool_calls.today.by_tool, null);
  // a v14/v19-shaped input with no day rows at all: the listed tools are all the read has
  const old = summarizeUsage({ toolRows: [{ tool: 'diem', hits: 2, last_day: TODAY }] }, { today: TODAY });
  assert.equal(old.mcp_tool_calls.total, 2);
  assert.equal(old.mcp_tool_calls.scope, 'window');
  assert.equal(old.mcp_tool_calls.today.total, 0, 'no day row: the day count is 0 here, never the window total');
  assert.equal(old.mcp_tool_calls.today.by_tool, null);
  // an empty read: everything 0, by_tool [] when the route did pass an (empty) per-day read
  const empty = summarizeUsage(null, { today: TODAY });
  assert.equal(empty.mcp_tool_calls.total, 0);
  assert.equal(empty.mcp_tool_calls.today.total, 0);
  assert.equal(empty.mcp_tool_calls.today.by_tool, null);
  assert.equal(empty.today.mcp_tool_calls, 0);
});

await test('v47: the note, the scope constant and the source note all say which field is one day and which is the window', () => {
  assert.equal(MCP_TOOL_CALLS_SCOPE, 'window');
  for (const txt of [USAGE_NOTE, MCP_TOOL_CALLS_NOTE]) {
    assert.ok(txt.includes('days[].mcp_tool_calls'), 'names the day-row field');
    assert.ok(txt.includes('window'), 'says the window');
    assert.ok(txt.includes('today'), 'names the today field');
  }
  assert.ok(USAGE_NOTE.includes('mcp_tool_calls.today'));
  assert.ok(MCP_TOOL_CALLS_NOTE.includes('14-day'));
});

// ── the route: GET /api/usage serves both fields agreeing on the same day, 200, small ──

// the worker env: a D1 with no board tables touched by /api/usage is enough; stubFetch keeps reads offline
const envOf = (db) => ({ DB: db });

let seq = 0;
const freshWorker = async () => (await import(`../worker/index.js?u=v47-${++seq}`)).default;

const call = async (worker, env, path, headers = {}) => {
  const waits = [];
  const res = await worker.fetch(new Request('https://app-price-board.example' + path, { headers }), env, { waitUntil: (p) => { waits.push(p); } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* html */ }
  await Promise.all(waits);
  return { res, text, body };
};

// seed the in-memory request_log the way the route reads it: one row per (day, group, path, ref, ua)
const seed = (db, day, path_group, path, hits) => {
  db.reqLog.set(`${day}|${path_group}|${path}|unattributed`, { day, path_group, path, referer_host: '', ua_class: 'unattributed', hits });
};

await test('v47 worker: GET /api/usage 200 — the 2027-01-01 shape (7 in the day row, 45 in the window) now reads the same on both fields for today', async () => {
  stubFetch();
  const worker = await freshWorker();
  const db = fakeD1();
  const today = new Date().toISOString().slice(0, 10);
  const d1 = new Date(Date.parse(`${today}T00:00:00.000Z`) - 86400000).toISOString().slice(0, 10);
  const d2 = new Date(Date.parse(`${today}T00:00:00.000Z`) - 2 * 86400000).toISOString().slice(0, 10);
  // two earlier days of tool calls (38 total) and today's 7 — the window sums to 45
  for (const [tool, hits] of [['get_model_price', 6], ['cheapest_models', 4]]) seed(db, d2, 'mcp_tool', tool, hits);
  for (const [tool, hits] of [['get_model_price', 12], ['cheapest_models', 8], ['price_history', 2], ['daily_finding', 1], ['price_changes', 5]]) seed(db, d1, 'mcp_tool', tool, hits);
  for (const [tool, hits] of [['get_model_price', 4], ['cheapest_models', 2], ['diem', 1]]) seed(db, today, 'mcp_tool', tool, hits);
  seed(db, today, 'mcp', '/mcp', 9);
  const r = await call(worker, envOf(db), '/api/usage?fresh=1');
  assert.equal(r.res.status, 200);
  const b = r.body;
  const dayRow = b.days.find((d) => d.day === today);
  const windowSum = b.days.reduce((a, d) => a + d.mcp_tool_calls, 0);
  assert.equal(dayRow.mcp_tool_calls, 7, 'the day row counts today only');
  assert.equal(windowSum, 45, 'the day rows sum to the window total');
  // the fields that must agree on the same day
  assert.equal(b.today.mcp_tool_calls, 7);
  assert.equal(b.mcp_tool_calls.today.day, today);
  assert.equal(b.mcp_tool_calls.today.total, dayRow.mcp_tool_calls, 'mcp_tool_calls.today.total === days[today].mcp_tool_calls');
  assert.equal(b.mcp_tool_calls.today.total, b.today.mcp_tool_calls);
  assert.deepEqual(b.mcp_tool_calls.today.by_tool, [
    { tool: 'get_model_price', calls: 4 },
    { tool: 'cheapest_models', calls: 2 },
    { tool: 'diem', calls: 1 },
  ]);
  // the window block keeps its keys and is labelled
  assert.equal(b.mcp_tool_calls.total, 45);
  assert.equal(b.mcp_tool_calls.scope, 'window');
  assert.equal(b.mcp_tool_calls.window_to, today);
  assert.equal(b.mcp_tool_calls.window_from, b.days[0].day);
  assert.equal(b.mcp_tool_calls.tools_total, 45);
  assert.equal(b.mcp_tool_calls.total, windowSum);
  assert.equal(b.mcp_tool_calls.calls.total, 45);
  const tools = Object.fromEntries(b.mcp_tool_calls.tools.map((t) => [t.tool, t.calls]));
  assert.deepEqual(tools, { get_model_price: 22, cheapest_models: 14, price_changes: 5, price_history: 2, daily_finding: 1, diem: 1 });
  // the response is still small
  assert.ok(r.text.length < 60000, `/api/usage body is ${r.text.length} bytes`);
  console.log(`     /api/usage ${r.text.length}b: day row ${dayRow.mcp_tool_calls}, window total ${b.mcp_tool_calls.total}, today.by_tool sums ${b.mcp_tool_calls.today.by_tool.reduce((a, t) => a + t.calls, 0)}`);
});

await test('v47 wiring: package.json runs this file', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.scripts.test.includes('test/v47-usage-scope.test.mjs'), 'npm test runs test/v47-usage-scope.test.mjs');
});

console.log(`\n${passed} passed, ${failed} failed`);
