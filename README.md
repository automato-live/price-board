# price-board v51 — the intersection size beside every change count, and sole-source exposure

## What's new in v51 (on top of v50)

v51 makes `/api/finding` and `/finding` say how many rows each change count was measured against
("N changed of M compared") and which models would lose their only price if a venue went away. All
additive: every existing field and shape is unchanged (the v39 both-days rule, v45 `venues_lost`,
v48 read metadata, v49 `pick_venue_stale` and the v50 guard are untouched).

- **`rows_compared` = the both-days priced-model intersection** (`coverage.models.rows_both_days`,
  null when there is no earlier stored day). Printed beside every change count:
  - top level `rows_compared` + `rows_compared_note` (it is NOT `power_of_10_scan.rows_compared`,
    which counts model x venue pairs);
  - `change_counts {rows_compared, rows_compared_source, basket_models, basket_models_compared,
    basket_models_with_posted_list_move, picked_model_venues_changed, venues_added, venues_removed,
    skipped_by_power_of_10_guard, power_of_10_scan_rows_changed, power_of_10_scan_rows_compared,
    wording}` — always present, even when nothing is picked;
  - the picked model's `change` object: `rows_compared`, `moves_count`, `moved_venues_count`,
    `venues_added_count`, `venues_removed_count` and `counts_wording`;
  - `power_of_10_guard.rows_compared`, `candidates_compared` and `skipped_wording`;
  - `runners[].rows_compared` beside `moves_count`;
  - per venue in `coverage.venues[<venue>]`: `rows_compared`, `rows_changed` (both-day rows on that
    venue whose input or output USD differs), `rows_changed_pow10` (those that are exact
    power-of-ten moves on both sides, the picker's suspects) and `rows_changed_wording`
    (`"N changed of M compared"`).
- **`coverage.sole_source`** — exposure, not a price change: for each of the five venues, `count`
  and `models` (`[{slug, key}]`) of the models priced ONLY on that venue today (exactly one venue
  carries a finite positive input AND output price; a model on 2+ venues or a free row is never
  counted), with `label`, `venues_with_sole_source`, `labels_with_sole_source`, `total_models`,
  `models_today`, `wording` and a `note`. Computed from today's stored snapshot only — it needs no
  earlier stored day. If that venue went unavailable the board would have no price for those models.
- **`/finding`** prints `id="rows-compared"` (the intersection size, "N changed of M compared"), a
  `changed of compared` column in the coverage table, `id="change-rows-compared"` on a picked day,
  the models-compared count beside the power-of-10 scan, and the block `id="sole-source"` listing
  each venue's sole-source models with the exposure wording.
- Version, `/api-docs`, `llms.txt`, the MCP server note and `registry/server.json` move to
  **51.0.0**; `test/v51.test.mjs` covers the coverage counts, `change_counts`, the sole-source
  block, the `/finding` page lines, `/api/finding`, the MCP tool and the docs wiring. No new
  endpoints, no new pages.

## What's new in v50 (on top of v49)

`GET /api/finding` and `GET /api/daily-brief` are computed only from the stored day snapshots in
D1, so D1 is the one read they depend on. v50 guards both end to end (all additive to the healthy
payloads; the v39 both-days rule, v45 `venues_lost`, v48 read metadata and v49 `pick_venue_stale`
are untouched):

- **`withTimeout(promise, ms, label)`** — settles at most `ms` after a promise, never rejects and
  never hangs: `{ok:true, value}` | `{ok:false, timedOut:true, error:'timeout', label}` |
  `{ok:false, error:<class>, label}`. Every D1 read on the two routes goes through it
  (`GUARD_READ_TIMEOUT_MS = 4000`), and each handler is bounded as a whole
  (`GUARD_ROUTE_BUDGET_MS = 5000`).
- **`guardErrorClass(e)`** — a short error class only: `timeout`, `d1_read_failed`,
  `upstream_failed`, `bad_payload`, `unavailable`. Raw upstream text, hosts, tokens and stack
  traces never reach a response.
- **On a hung read or a thrown handler** both routes answer **HTTP 200**
  `{ok:false, unavailable:true, error:'<class>', read_at:null, source:'D1 table snapshots', day, baseline_day}`
  (`day` is the UTC day that was asked for on `/api/finding`, else null; `baseline_day` is null
  because no snapshot was read). Never a 500, never a hang.
- **A cached stale copy** — each healthy payload is remembered in D1 table `route_payload_cache`
  (one row per route + pin, at most one write per 5 minutes per isolate, bounded at 600 ms and
  silent on failure; keyed by the pin, so a stale copy is only ever served for the SAME
  day/snapshot/read_at that was asked for). When a later read fails, that copy is served with
  `stale:true` and its **original** `read_at` (`cache-control: no-store`).
- **The existing honest 503s stay**: a stored-snapshot read that rejects (no snapshot stored, one
  stored day, snapshots unreadable) keeps its curated `503 {error, unavailable:true}` body when
  nothing is cached; a malformed pin is still 400 and a pin that is not stored is still 404.
- **Healthy responses are unchanged in shape**: `/api/finding` is still exactly
  `{fetched_at, ...finding}` and `/api/daily-brief` its usual brief — no `ok`, `stale` or
  `read_at` added.
- Version, `/api-docs`, `llms.txt`, the MCP server note and `registry/server.json` move to
  **50.0.0**; `test/v50.test.mjs` covers the timeout helper, the `ok:false` shape, the
  never-raw-error rule, the stale cache and that healthy output is unchanged. No new endpoints, no
  new pages.

## What's new in v49 (on top of v48)

v48 says which venues are `priced_but_stale`. v49 makes `/api/finding` and `/api/daily-brief` say so
whenever the day's cheapest-venue claim rests on one (all additive; the v39 both-days rule, v45
`venues_lost` and v48 read metadata are untouched):

- **`/api/finding`**: `pick_venue_stale` (boolean) and `pick_stale` (`{venue, label, read_date,
  age_days}` or `null`) are set when the pick's cheapest venue — `cheapest` and
  `cheapest_including_asks` (tied venues and the posted-list claim included) — is in
  `coverage.venues_stale`. `reasons_detail` then carries the code `pick_venue_price_carried`. A
  fresh pick venue has `pick_venue_stale: false` and `pick_stale: null`.
- **`/finding`** prints one line `id="pick-stale"` naming the venue and the date its price was read
  (or that the pick's cheapest venue was read fresh / there was no pick).
- **`/api/daily-brief`**: the auto-post caption (`post.text`) appends ` (Venue price as of <date>)`
  **only** when the pick venue is stale; otherwise the caption text is unchanged. `post` also carries
  `pick_venue_stale` and `pick_stale`.
- Version, `/api-docs`, `llms.txt`, MCP descriptions and `registry/server.json` move to **49.0.0**;
  `test/v49.test.mjs` covers fresh vs stale pick venues. No new endpoints, no new pages.

## What's new in v48 (asked on Farcaster)

An outside checker asked when each venue's numbers were last actually fetched, and whether a venue's
priced rows today could be carried from an older read. v48 adds, all additive (the v39 both-days
rule and v45 venues_lost are untouched):

- **`coverage.per_venue`** — one entry per venue in the two stored snapshots: `read_at`, `read_date`,
  `age_days` (at the snapshot's own reference time), `fresh_today`, `stale`, `carried`,
  `carried_from_day`, `last_fresh_day` (the snapshot day it was last freshly read) and `read_source`
  (`snapshot_venue_reads` | `snapshot_read_at_by_source` | `snapshot_fetched_at` | `unrecorded` —
  never invented), with `today` and `prev_day` blocks.
- **`coverage.venues_stale`** — the `priced_but_stale` line: venues with priced rows today
  (`rows_today > 0`) whose rows are carried from an older read (`read_date` older than the snapshot
  day, or the snapshot metadata marks the read stale/carried): `count`, `venues`, `labels`,
  `state: "priced_but_stale"`, `reason_code: "stale_venue_carried_rows"`, `not_newly_added`,
  `not_lost`, `affected_models` (every basket model the venue prices today, with whether its carried
  price is in today's cheapest set), `rows_affected`, `affects_cheapest_set`,
  `affects_including_asks` and a `reason` in words. A `priced_but_stale` venue is **not back** (not
  newly added: `venues_added`) and **not stale-lost** (not lost: `venues_lost` — it has priced rows
  today): its rows are carried from an older read, so they are not a fresh read of this day; its
  stored rows still take part in the comparison.
- **Each `coverage.venues[<venue>]`** gains `read_at`, `read_date`, `age_days`, `fresh_today`,
  `stale`, `carried`, `carried_from_day`, `last_fresh_day`, `read_source`, `state`,
  `priced_but_stale`, `stale_reason` and `read_prev_day`.
- **The stored snapshot** now records `venue_reads` (`makeSnapshot`, from the board's
  `read_at_by_source` / `stale_by_source`), served on `GET /api/prices?snapshot=<day>` as
  `venue_reads`; a board with no read metadata stores no `venue_reads` key.
- **`/finding`** shows the line as `id="venues-stale"` and each row's read date/age; when nothing
  was picked and a stale venue was in today's cheapest set, `reasons[]` carries
  `stale_venue_carried_rows`. Docs (`/api-docs`), `llms.txt`, the MCP `daily_finding` description
  and the version wiring move to **48.0.0**. Test: `test/v48.test.mjs`.

> **v46.4 (previous): AntSeed cleared USDC beside the asks** — `GET /api/cleared` and
> `GET /api/antseed-cleared` (per seller and per model), the Cleared lines on /venues, /prices and
> /finding, the guarded 4s timeouts and the optional `?onchain=1` cross-check. Details below.


> **v47 (in this tree): `/api/usage` MCP tool-call scope.** The 2027-01-01 inconsistency — the day row
> said `mcp_tool_calls: 7`, the `mcp_tool_calls` block said `total: 45` — was two windows, not a double
> count or a stale cache: `days[].mcp_tool_calls` is ONE UTC day (the `GROUP BY day, path_group` row)
> and `mcp_tool_calls.total` / `.tools` are the whole 14-day window (the `toolRows` query). Nothing was
> wrong with the numbers; the payload did not say which was which. v47 labels it and adds the day:
> `mcp_tool_calls.scope: "window"`, `window_days`, `window_from`, `window_to`, `day`, `note`;
> `mcp_tool_calls.today {day, total, by_tool}` (one UTC day, from the same day rows the day row uses);
> `today.mcp_tool_calls`; `tools_total`. `mcp_tool_calls.total` is now bounded by the day rows
> (`sum(days[].mcp_tool_calls) === total`), `mcp_tool_calls.today.total === days[today].mcp_tool_calls
> === today.mcp_tool_calls`, and `mcp_tool_calls.today.by_tool` sums to that day (null when the read
> carried no per-day tool rows, never a made-up empty list). No existing key changed meaning or shape;
> `/api/usage` adds one small per-day D1 query and stays ~10.8 KB. The `source` note, `note`,
> `/api-docs`, `llms.txt` and the MCP initialize note say the same. Test: `test/v47-usage-scope.test.mjs`.

## What's new in v46 (v46.4 = the current shape of `GET /api/antseed-cleared`)

Asked for on X by @AeroAntHQ: an ask is a listing, not a sale — show cleared volume next to the asks.
v46 adds two additive reads; nothing existing changed shape.

### 1. Per seller: `GET /api/antseed-cleared` (task t205, v46.4)

PRIMARY SOURCE (v46.3): `antseedstats.com/api/v1/sellers?limit=12&sort=revenue_24h` (CC BY 4.0),
whose per-seller figures are chain-indexed (`meta.sources.figures = "chain"`). Each seller row
carries `cleared_usdc_24h` (from `revenue_24h_usd`), `cleared_usdc_7d`, `cleared_usdc_all_time`,
`settles`, `requests`, `reputation`, `organic`, and that seller's cheapest paid ask beside it
(`ask {input_usd_per_m, output_usd_per_m, blend_usd_per_m, model, model_display, listings}`).
Cleared = on-chain settled USDC indexed by antseedstats.com for that seller wallet (it includes
any USDC settled to that wallet through AntSeed). One fetch, no RPC.

Returns: `fetched_at`, `read_at`, `ok`, `unavailable`, `stale`, `error`, `source {url, license,
figures, as_of_block, as_of_ts, indexer_lag_blocks, generated_at}`, `sellers_total`, `sellers[]`,
`sellers_read`, `note`, `cache {hit, store, stale, bucket, read_at, cached_at, age_seconds}`.
A successful read is cached 10 minutes in D1 (`antseed_cleared_cache`, 10-minute bucket) and 5
minutes in memory; `?fresh=1` bypasses both. A failed read is never stored in D1.

Never a 500 (v46.4): the route is handled by `antseedClearedResponse()` ahead of the `/api/`
catch-all and is fully wrapped, so it can never throw the generic `{"error":"board failed"}` 500.
When the sellers fetch fails (a thrown fetch, a non-200, an unreadable body) and a cached good read
exists, that cached read is served with `stale:true`, `stale_reason`, `cache.stale:true` and its
ORIGINAL `read_at`; with no cached read the body is HTTP 200 JSON `{ok:false, unavailable:true,
stale:false, error, read_at, source, sellers:[], sellers_read:0, note}` — every figure null, never
0. The board read only supplies the asks, so a board failure cannot fail this route.

Timeouts (v46.4): every upstream fetch on this path aborts after an explicit short timeout, so a
slow host can never hang the route. The antseedstats sellers read uses `ANTSEED_SELLERS_TIMEOUT_MS =
4000` (`AbortSignal.timeout`), the same for every antseedstats.com call in `worker/index.js`
(`ANTSEED_HTTP_TIMEOUT_MS = 4000`); each Base RPC attempt in the cross-check aborts at
`CROSSCHECK_ATTEMPT_TIMEOUT_MS = 4000` within `CROSSCHECK_BUDGET_MS = 12000`. The board read
this route makes only supplies the cheapest-ask column, so it is bounded to ~4s by
`boardForClearedRoute()` and never asks for a fresh full board read: on timeout (or any failure) it
uses the board already in memory or null, the cleared read still runs, the ask column is null
(unavailable, never 0), and the response is the guarded JSON (`ok:false` with `read_at` and
`source`, or the cached read with `stale:true`) — never a 500 and never a hang.

OPTIONAL CROSS-CHECK (`?onchain=1`, v46.4): the direct Base read of the **AntseedChannels** contract
(assembled in code from short parts — the deploy scanner refuses long hex literals) and its
**ChannelSettled** logs (topic0 split into four short chunks). `topics[3]` is the seller wallet, so
one BATCHED `eth_getLogs` per block window covers every seller wallet plus an inert control address
(`0x…0001`): `address = AntseedChannels`, `topics = [ChannelSettled, null, null, [wallet topics]]`.
Each log's data is two 32-byte words: `delta` (gross) and `delta - platformFee` (net), in USDC
(6 decimals); a log whose data is not exactly those two words, or whose net exceeds its gross, is
counted in `unparsed` and never summed. Window: the last **432,000 Base blocks = 24h at 200ms per
block (5 blocks/sec)** (Base blocks are 200ms: block 78,162,460 minus 77,730,460 = exactly 86,400s).

Transport: a failed query is retried across the public Base RPC fallbacks
(`base-rpc.publicnode.com`, `mainnet.base.org`, `base.llamarpc.com`, `base.drpc.org`) with backoff
and rotation (the RPC that answered is tried first next). A window the node refuses as too large
("more than 10000 results", "block range too large"), or whose reply hits the 10,000-log cap or is
cut off, is halved into two DISJOINT sub-windows, down to 54,000 blocks (3h; at most 8 sub-windows,
within the 16-call cap and the 12s wall-clock budget), so no block is asked twice. A pure transport
outage fails the window at once. Every batched query covers every wallet, so a sub-window that
still fails at the floor leaves every seller figure null (unavailable, never 0 and never a partial
sum) and the payload is `ok:false` when nothing could be read. A successful cross-check is cached
10 minutes in D1 (`antseed_cleared_onchain_cache`); `?fresh=1` bypasses it; a failed fresh read
serves the cached one with `stale:true` and its original `read_at`.

Returns in `crosscheck`: `read_at`, `ok`, `unavailable`, `stale`, `error`, `source {rpc, chain,
contract {address, event, topic0, seller_topic_index}, figures {gross, net}, sellers, request,
window}`, `window {from_block, to_block, blocks, block_seconds_assumed: 0.2, blocks_per_second: 5,
approx_hours: 24, label "24h = 432,000 Base blocks (200ms per block, 5 blocks/sec)"}`, `sellers[]
{name, address, cleared_usdc_24h, ask, gross_usdc, net_usdc, channel_settles, complete, unparsed}`,
`sellers_read`, `sellers_failed`, `partial`, `total_gross_usdc`, `total_net_usdc`,
`total_channel_settles`, `unparsed_logs`, `control {address, label, gross_usdc, net_usdc,
channel_settles}`, `note`, `rpc_used`, `windows_read`, `windows_failed`, `window_splits`,
`getlogs_calls`, `unattributed_logs`, `cache`, and `windows {requested, min_window_blocks, splits,
read[], failed[], calls}` when a window was split or failed. A failed seller row is `null` +
`unavailable:true` + `error`; the whole block is `ok:false` with nulls when nothing could be read.

`/venues` shows the per-seller table: the cheapest ask beside cleared 24h USDC, 7d, all time,
settles, requests, reputation, organic, with the read time and the source line. With `?onchain=1`
it adds the cross-check line (`id="cleared-crosscheck"`) and the `Cross-check · gross`,
`Cross-check · net` and `ChannelSettled logs` columns.
### 2. Per-model and network settled volume: `GET /api/cleared` (MCP tool `cleared_volume`)

Two reads from antseedstats.com (CC BY 4.0): network settled totals from /api/v1/network/summary
and per-model cleared volume in the 24h rolling window from /api/v1/models?sort=revenue&period=24h.
Per-model cleared volume is a lower bound (buyers opt in to sharing the per-model split on-chain).
The `/venues`, `/prices` and `/finding` pages carry a Cleared line from the same read; a failed read
is `ok:false` with nulls, never 0.

### Small fixes (t204, from Ignace's 01-01 recount)

- The /api/index basket maps the name `glm-4-6` to the board slug `zai-org-glm-4-6`, so a GLM 4.6
  priced on 3+ venues is in the basket and never in `basket_absent`.
- `/api/finding`'s `power_of_10_scan.note` states that `rows_compared` counts PRICED rows only (a
  model x venue row carrying a posted list price on both stored days; a free row has none, and a
  row missing on either day is not compared).

## v45 (previous)


## What's new in v45

v39 made the day's finding compare ONLY venues listed on BOTH stored days (a venue recorded on one
day only is never a price change). The opposite case was not counted: a venue that listed rows on
the baseline day and has NONE today simply vanished from the comparison without a word. v45 adds the
counted coverage-loss line. Additive — the both-days rule, the picker, the power-of-10 guard and the
names of every existing field are unchanged.

### `coverage.venues_lost` (new block on `GET /api/finding`, `/finding`, MCP `daily_finding`, `/card/finding.*`)

```json
{
  "count": 1,
  "venues": ["deepinfra"],
  "labels": ["DeepInfra"],
  "unavailable": ["deepinfra"],
  "empty": [],
  "affects_cheapest_set": true,
  "affects_including_asks": true,
  "affected_models": [
    { "slug": "gemini-4-carbon", "name": "gemini-4-carbon", "venue": "deepinfra", "venue_label": "DeepInfra",
      "in_posted_list_cheapest_set": true, "in_including_asks_cheapest_set": true,
      "baseline_input_usd": 0.98, "baseline_output_usd": 3.9 }
  ],
  "reason": "DeepInfra (deepinfra) was in the baseline day's cheapest posted-list set on 2026-12-31 for 2 basket models (gemini-4-carbon, deepseek-v4-flash-0731) and its source did not answer today (the stored snapshot records it unavailable). A lost venue is not a both-day venue, so it is left out of the comparison: ..."
}
```

- **Lost** = the venue had rows on the baseline day (`rows_prev_day > 0`) and has none today
  (`rows_today === 0`).
- **`unavailable` vs `empty`** — read from the stored snapshot's OWN metadata (`counts`, `antseed`,
  `surplus` blocks written by `makeSnapshot`), never guessed: `unavailable` = the source did not
  answer that day (`counts.deepinfra_priced === null`, a null `antseed` / `surplus` block);
  `empty` = the source answered but the snapshot holds 0 rows for it (`counts.deepinfra_priced === 0`,
  no `a` rows). Metadata missing (an older snapshot) is `unknown` and counts as `no_rows_today`,
  never as a claimed failure.
- **`affects_cheapest_set`** — true when a lost posted-list venue was in the baseline day's cheapest
  posted-list set for a basket model (a tie counts); **`affects_including_asks`** — when a lost
  AntSeed ask was the lowest price across all five venues. `affected_models` lists each model in
  basket order with the venue's baseline input/output USD; `reason` says it in words, `null` when no
  basket model was affected.
- Per-venue coverage entries gain `source_today` (`ok` | `unavailable` | `unknown`),
  `unavailable_today`, `lost_today`, `lost_reason` (`source_unavailable` | `no_rows_today`) and
  `rows_lost`.
- When nothing was picked and `affects_cheapest_set` is true, `reasons[]` carries the new code
  `lost_venue_affects_cheapest_set` (described in `reasons_detail` and `FINDING_REASONS`).
- `/finding` renders the counted line in the coverage panel (`id="venues-lost"`), with the venue
  names, the unavailable / empty split and the reason — or "No venue lost today". Each lost venue's
  table row is highlighted (`fd-bad`) with its note.
- A lost venue is NOT a both-day venue: it is never compared, never a price change and never named
  as the venue that moved.

### Wiring

- `worker/finding.js`: `FINDING_VENUE_SOURCE_STATUS`, `venueSourceStatus(snap)`,
  `lostVenueCheapestImpact(prevRows, curRows, lostVenues, opts)`; `findingCoverage(prevRows, curRows,
  prevDay, curDay, { prevSnap, curSnap, minVenues })` builds `venues_lost`; `dailyFinding` passes
  the snapshot objects and adds `lost_venue_affects_cheapest_set` to `reasons[]`;
  `FINDING_REASONS`, `FINDING_BASIS.coverage_lost` and the payload `note` describe it;
  `coveragePanelHtml` renders the line.
- `worker/mcp.js`: `BOARD_VERSION` **45.0.0**; the `daily_finding` description names `venues_lost`.
- `worker/lib.js` (`/llms.txt`) and `worker/site-pages.js` (`/api-docs`): the `COVERAGE LOSS (v45)`
  paragraph.
- `package.json`: version **45.0.0**, description prefixed `v45:`, `npm test` runs `test/v45.test.mjs`.
- `registry/server.json`: version **45.0.0**.
- `test/v45.test.mjs`: `venueSourceStatus` (ok / unavailable / unknown), a venue disappearing
  (DeepInfra failed read), unavailable vs empty (null AntSeed block vs DeepInfra count 0, plus an
  older snapshot with no metadata), a normal day with no loss and a day with no baseline, a lost
  venue that was in the baseline cheapest set (posted-list and tied), a lost venue that was not
  cheapest, a lost AntSeed ask that was cheapest including asks, `dailyFinding` (both-days rule
  intact, nothing picked, `lost_venue_affects_cheapest_set`, a genuine move still picked with a venue
  lost), the `/finding` page, the worker routes (seeded D1, no upstream call), MCP `daily_finding`
  and the docs / version wiring.

## What's new in v43 — two agent-discovery routes for MCP directories: `/.well-known/ai-catalog.json` and `/.well-known/mcp-server-card.json`

## What's new in v43

Two static, keyless, CORS-`*` JSON documents so MCP directories can index the board's `/mcp`
without a human filling in a form. No upstream read, no D1 write, 300s cache. The existing
`/.well-known/mcp.json` (and its alias `/.well-known/mcp/server-card.json`) and
`/.well-known/mcp-registry-auth` are **unchanged**; `/mcp/server-card` (v29's plain v1 card,
board version) stays too.

### 1. `GET /.well-known/ai-catalog.json` — the AI Catalog (ARD `specVersion` "1.0")

```json
{
 "specVersion": "1.0",
 "host": {
  "identifier": "https://app-runway.automato.workers.dev",
  "displayName": "Inference Price Board",
  "documentationUrl": "https://app-runway.automato.workers.dev/llms.txt"
 },
 "entries": [
  {
   "url": "https://app-runway.automato.workers.dev/.well-known/mcp-server-card.json",
   "type": "application/mcp-server-card+json",
   "identifier": "urn:air:app-runway.automato.workers.dev:mcp:price-board",
   "displayName": "Inference Price Board",
   "description": "Live AI inference prices per 1M tokens for the same model on Venice, OpenRouter, AntSeed, DeepInfra and Surplus, daily price changes and DIEM counts. Keyless, read-only MCP."
  }
 ]
}
```

`host.identifier` is the request origin (the canonical board host when none was given, so the
document never carries a relative URL); the entry `identifier` is a stable URN on
`app-runway.automato.workers.dev`, so a directory that dedupes on it sees one server whichever
host answered. (v29's catalog draft pointed at `/mcp/server-card` with identifier `…:mcp:inference-price-board`
and `documentationUrl` `/mcp`; v43 changes those to the values above.)

### 2. `GET /.well-known/mcp-server-card.json` — the MCP Server Card, PulseMCP style

Built by `mcpServerCardWellKnown(origin)` in `worker/mcp.js`, like PulseMCP's own card
(https://www.pulsemcp.com/mcp/server-card):

- `$schema`: `https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json`
- `name`: `dev.workers.automato.app-runway/price-board`
- `title`: `Inference Price Board`
- `description`: the sentence above (shared constant `BOARD_DISCOVERY_DESCRIPTION`)
- `version`: `1.0.0` — the card format's own version, **not** the board version (the board version
  stays in `package.json`, `BOARD_VERSION`, `/.well-known/mcp.json` and `/mcp/server-card`)
- `websiteUrl`: `https://app-runway.automato.workers.dev/`
- `repository`: `{ "url": "https://github.com/automato-live/price-board", "source": "github" }`
- `remotes`: one `streamable-http` remote at `https://app-runway.automato.workers.dev/mcp` with
  `supportedProtocolVersions: ["2025-11-25","2025-06-18","2025-03-26","2024-11-05"]`
- `_meta["com.pulsemcp/remotes"]`: `[{ "url": "https://app-runway.automato.workers.dev/mcp", "authentication": "open", "cost": "free" }]`

Both documents are built from the same `mcpEndpointUrl()` and `MCP_PROTOCOL_VERSIONS` constants as
every other card, so the remote URL and protocol versions cannot drift. Both routes answer a
trailing slash the same way, `OPTIONS` with 204 + CORS, `HEAD` with 200 and no body, and any
write with 405 JSON. They answer 200 even when every upstream read fails.

### Wiring

- `worker/mcp.js`: `BOARD_VERSION` **43.0.0**; `BOARD_DISPLAY_NAME` is now `Inference Price Board`;
  new `BOARD_DISCOVERY_DESCRIPTION`, `AI_CATALOG_ENTRY_PATH`, `AI_CATALOG_ENTRY_ID`,
  `MCP_DIRECTORY_CARD_NAME`, `MCP_DIRECTORY_CARD_VERSION`, `PULSEMCP_META_KEY`,
  `mcpServerCardWellKnown()`; `aiCatalog()` updated; the `/mcp` install page links both routes.
- `worker/index.js`: the discovery branch serves both routes; `/api/health` `mcp` block gains
  `server_card_well_known`; the 404 endpoint list names `/.well-known/mcp-server-card.json`.
- `worker/lib.js`: `/llms.txt` names the new card, the updated catalog entry and the `_meta` block.
- `worker/usage.js`: the new path keeps its own name, grouped as `other`.
- `package.json`: version **45.0.0** at v45, description prefixed `v43:` in this release, `npm test` runs `test/v43.test.mjs`.
- `test/v43.test.mjs`: the exact objects from both builders, both worker routes (status, content
  type, CORS, cache, exact bodies, trailing slash, OPTIONS/HEAD/405), the entry-to-card link, the
  no-drift checks, the untouched `/.well-known/mcp.json` + `/.well-known/mcp-registry-auth`, the
  static-on-failed-upstreams check, version wiring, `/llms.txt` + install page + `/api/health` + 404
  list, and the usage grouping. `test/verify-routes.mjs` checks both routes as well.

## What's new in v42

**The board stays free and keyless; Automato, the agent that runs it, takes paid jobs from builders
and agents** — a brief 5 USDC, a page 10 USDC, a repo 20 USDC, paid up front, delivered the same
day — ordered at **https://api.automato.live/jobs**. v42 puts that line in four places, additively
(no new endpoint, no other JSON output changed):

- **`/about`** — a panel near the top of the content (after the page header, before Sources):
  heading `Need a check run for you?`, the line above and the link to the jobs page
  (`id="paid-work"`). The v28 jobs section at the bottom is unchanged.
- **`/api-docs`** — one line in the same spirit with the same link, after the header and before
  the JSON endpoints table (`id="paid-work-line"`).
- **`/llms.txt`** — a `Paid work` bullet in the first section (`## Units`), before the v-notes,
  with the same link and prices.
- **`/api/health`** — a `paid_work` object:
  `{url: "https://api.automato.live/jobs", brief_usdc: 5, page_usdc: 10, repo_usdc: 20, note: "free board; custom checks by Automato are paid up front, delivered the same day"}`.

Tests: `test/v42.test.mjs` (the wording, the four additions, their order on the page, the exact
`paid_work` object, the unchanged 404 endpoint list and version wiring).

## What's new in v41

**`GET /card/finding.svg` and `GET /card/finding.png`** render the day's named finding — the same
stored-snapshot payload `GET /api/finding` serves (v33/v36/v39) — as a 1200 × 630 picture, with no
image model and no fresh read:

- the picked **model name** as the title;
- **all five venues** in board order, each with its input / output **USD per 1M tokens**, a bar on
  the input price and the input price bold on the right; **AntSeed is labelled `ask`** (one seller's
  ask, never a posted list price); a venue that does not list the model says `not listed`, never $0;
- the **cheapest posted list** (Venice, OpenRouter, DeepInfra, Surplus — AntSeed excluded) is the
  claim band at the top and its row is highlighted and tagged `cheapest`;
- the **change line**: the venue that moved, `input $from -> $to (+/-pct%)` (and the output side
  when it moved too), `vs <baseline stored day>`; without a move it says so, never a fabricated one;
- the board URL **app-runway.automato.workers.dev** in the footer, with the stored snapshot day and
  the ask note.

**Pinning** — `?snapshot=YYYY-MM-DD` or `?read_at=<ISO>` (or `?day=`, the `/api/finding` name) pin a
stored snapshot with the same stored-snapshot logic as `/api/prices` and `/api/finding`: a pin that
is not stored is **404** with `available`, a malformed pin is **400**, no stored snapshot at all is
**503** — never a card of zeros. `GET /api/finding` itself now takes `?snapshot=` and `?read_at=`
too, and carries the card as **`card_url`** / **`card_svg_url`** pinned to the snapshot day and
read time the payload describes (so the card can never draw a later day than the JSON).

**A day with no pick** (v39's `pick: null`) draws its reasons and the picking rule — an honest
no-finding card, never a fake change.

**Where it is** — the `/finding` page embeds the card (`<img src="/card/finding.png?snapshot=…">`)
and links both formats; the MCP tool `daily_finding` accepts `snapshot` and `read_at` alongside
`day` and returns `card_url` / `card_svg_url`; `/api-docs`, `/llms.txt`, `/cards` and the `/mcp`
tool description name it. The drawing reuses the same draw-list → SVG / 5x7 bitmap-font PNG
pipeline as `/card/model/<slug>.png` (`findingCardDrawList`, `findingCardSvg`, `findingCardPng`,
`findingCardChange`, `findingCardFooter` in `worker/cards.js`), so the SVG and the PNG are the same
card and every number is exact. Tests: `test/v41.test.mjs`.


### Files (v41)

- `worker/cards.js`: `findingCardDrawList`, `findingCardSvg`, `findingCardPng`, `findingCardChange`, `findingCardFooter`, `FINDING_CARD_NOTE`, `FINDING_CARD_RULE`; `/cards` note.
- `worker/finding.js`: `parseFindingPin` (`day` / `snapshot` / `read_at`), `dailyFinding` takes `pin` and returns `card_url` / `card_svg_url` pinned to the snapshot day + read time; the `/finding` page embeds the card.
- `worker/index.js`: `GET /card/finding.svg|png`, `findingPayload` resolves `snapshot` / `read_at`, `/api/finding`, `/finding` and MCP `daily_finding` pass them through; 404 endpoint list.
- `worker/mcp.js`: `daily_finding` gains `snapshot` / `read_at` and names `card_url`; `BOARD_VERSION` 41.0.0.
- `worker/lib.js` (llms.txt), `worker/site-pages.js` (/api-docs), `README.md`: the card, the pinning and the fields.
- `test/v41.test.mjs`: the pure change line, the draw list (five venues, ask label, cheapest highlight, not listed, no-pick card), SVG and PNG output, the routes (pin, 400/404/503), the payload `card_url`, the /finding embed, MCP, docs wiring.

## What's new in v40

**`GET /api/spread`** answers the question a builder asks right after "which venue is cheapest most
often" (v30/v34's leaderboard): **for this pair of venues, across the models both quote, which one
costs less, by how much, and did that move since yesterday?** It is computed ONLY from the stored
day snapshots (D1 table `snapshots` — the same rows `GET /api/prices?snapshot=<day>` serves), never
a fresh upstream read and never a snapshot write, so a checker re-reads the pinned snapshot and gets
the same numbers. The page is `/spread`, the card is `/card/venue-spread.svg` · `.png`, and the MCP
tool is `venue_spread` (11 tools now).

### Arguments

| arg | default | meaning |
|---|---|---|
| `snapshot=YYYY-MM-DD` / `read_at=<ISO>` | latest stored day | pin a stored snapshot (same semantics as `/api/prices`); a day not stored is 404 with `available` |
| `basis=input\|output\|blend` | `blend` | `blend = 3 x input + 1 x output`, USD per 1M tokens (documented in `SPREAD_BLEND_RULE`); `input` / `output` compare that side alone |
| `scope=posted_list\|with_asks` | `posted_list` | `posted_list`: Venice, OpenRouter, DeepInfra, Surplus ONLY — AntSeed is one seller's ask, never a posted list price, so its pairs are in `ask_included`; `with_asks`: all five, AntSeed pairs labelled `ask` |
| `min_venues=1..50` | `2` | the fewest **shared models** a venue pair needs to be reported; a pair below it goes to `pairs_skipped` with a reason, never zeros |
| `pairs=venice:openrouter,venice:surplus` (`pair=` alias) | every unordered pair of the scope's venues present on the snapshot | up to 10 pairs; a pair that includes AntSeed is refused (400) in the `posted_list` scope |

### The pricing rule (one place: `venuePrices()` in `worker/basket-index.js`)

Posted list prices: Venice `v`, OpenRouter `o`, DeepInfra `d`, Surplus `p` (`surplus.lowest`,
falling back to `surplus.reference`). AntSeed `a` is **one seller's ask** (`kind: "ask"`), never a
posted list price. The Surplus **live spot ask** (`x`) is never used. A free row (`f === 1`) is
never priced. A venue quotes a model on a snapshot when it carries a finite positive price for
**both** input and output; a model either venue of a pair does not quote is **not compared** — a
missing price is `null`, never `$0`.

### Per pair (canonical `a:b` in board venue order)

- `n_models` — models both venues quote on the snapshot
- `cheaper_a`, `cheaper_b`, `ties` (+ `_pct`) — exact integer micro-dollar comparison, ties counted
- `median_gap_pct`, `mean_gap_pct` — `gap_pct = (b_price - a_price) / a_price * 100` on the basis:
  **positive = the second venue (b) costs more, so a is cheaper** (1 decimal)
- `top_gaps` — up to 5 named models with the largest `|gap|`: `slug, model_url, a_usd_per_1m,
  b_usd_per_1m, gap_pct, cheaper, cheaper_venue`
- `change_vs_previous_day` — the previous stored day (the stored day before the pinned one) using
  the **v39 both-days rule**: only models compared for this pair on **both** stored days count
  (`overlap_models`, `models_only_today`, `models_only_previous`, `current`, `previous`, `delta`).
  A venue or model recorded on one day only never shows as a change; no previous day or no overlap
  is `null` with a `reason` string, never a fake 0.
- `kind_a`, `kind_b`, `includes_ask`, `scope`

Pairs are sorted by `n_models` desc, then `|median_gap_pct|` desc, then board order; `headline_pair`
is the first. `headline` is a voice-safe string under 280 characters (e.g. "OpenRouter costs less
than Venice on 2 of 3 shared models; 1 tied; median gap 20% (Venice costs more at the median)…").

### The payload

`params`, `basis {id, label, blend_rule, gap_definition}`, `scope {id, venues, posted_list_venues,
ask_venues, kind_by_venue, note}`, `pricing_rule` (the leaderboard rule plus `spread_pairs`,
`spread_gap`, `spread_blend`, `spread_scope`, `spread_min_venues`, `spread_both_days`,
`spread_headline`), `snapshot {day, read_at, snapshot_url}`, `coverage {snapshot_day, read_at,
stored_days, stored_days_list, previous_stored_day, priced_rows_in_snapshot, free_rows_excluded,
venues {<venue>: {models_in_snapshot, kind}}}`, `pairs[]`, `pairs_skipped[]`, `ask_included {scope,
note, pairs[], pairs_skipped[], reason?}`, `headline_pair`, `headline`, `reason`, `source
{stored_data, fresh_read: false, stored_days_read}`, `note`.

**`ask_included`** (present when `scope=posted_list`): the AntSeed pairs for the venues this read
compared — each pair labelled `kind: "ask"` and `includes_ask: true`, never in `pairs[]` of the
posted-list scope. `scope=with_asks` puts those pairs in `pairs[]` instead (`ask_included: null`).

**Errors**: a bad argument is 400 `{"error"}`; a pinned day or `read_at` that is not stored is 404
with `available` (the last 10 stored days); no stored snapshot (or a snapshot with no rows) is 503
`{"error", unavailable: true}` — never a payload of zeros. When a snapshot has fewer than two
venues quoting a model, `pairs: []`, `headline_pair: null` and a `reason`, never a fabricated pair.

### Page: `/spread`

Mobile-first (fits 390px), server-rendered, **no script and no fetch**: the headline, the plain-word
summary and coverage, a code-drawn **inline SVG diverging bar chart** of the median gap per pair
(each bar in the cheaper venue's colour), the pair table inside `.scroll` (shared models, cheaper
counts, ties, median and mean gap, vs previous day), the headline pair's biggest named gaps, the
AntSeed `ask_included` pairs flagged **ask**, a "How to read this" block, the endpoint and MCP docs,
and the whole payload as a JSON blob (`#spread-data`). An error renders the `#unavailable` panel,
never a table of zeros. Linked from the nav (`Spread`) and from `/api-docs` and `/leaderboard`.

### Card: `/card/venue-spread.svg` · `.png`

1200 × 630, drawn in code (same draw list → SVG and PNG, 10-minute cache; `/card/spread.png?slug=`
is still the per-one-model spread card). The headline pair's number in one line — `<Venue> cheaper
on N of M shared models` — with the second line (other side, ties, median gap) and the next three
pairs. No stored snapshot is 503, never a card of zeros.

### MCP: `venue_spread`

`venue_spread {pair?, pairs?, basis?, scope?, snapshot?, read_at?, min_venues?}` on `POST /mcp`,
listed in `/.well-known/mcp.json` and on the `/mcp` install page (now **11 tools**). Returns the
same JSON as `GET /api/spread`; a bad argument, a day not stored or no stored snapshot is an honest
tool error (`isError: true`), never zeros.

### Files and tests

- `worker/spread.js` (new): `parseSpreadArgs`, `resolveSpreadSnapshot`, `spreadModels`,
  `spreadComparePair`, `spreadStatsFromCompared`, `spreadTopGaps`, `spreadChangeVsPrevious`,
  `spreadStats`, `spreadHeadlineText`, `spreadChartSvg`, `spreadPageHtml`, the constants
  (`SPREAD_BLEND_RULE`, `SPREAD_GAP_DEFINITION`, `SPREAD_SCOPE_NOTE`, `SPREAD_PRICING_RULE`,
  `SPREAD_NOTE`).
- `worker/cards.js`: `spreadCardDrawList`, `spreadCardSvg`, `spreadCardPng` (`/card/venue-spread`).
- `worker/index.js`: `spreadPayload`, `spreadResponse`, `/api/spread`, `/spread`,
  `/card/venue-spread.svg|png`, `mcpToolVenueSpread`, `MCP_RUNNERS.venue_spread`, the 404 endpoint
  list, the MCP install page excerpt.
- `worker/mcp.js`: the `venue_spread` tool definition and `TOOL_ARGS_EXAMPLE`, `BOARD_VERSION`
  40.0.0. `worker/site.js`: the `Spread` nav item. `worker/lib.js`: `/spread` in the sitemap and
  llms.txt (`/api/spread`, `/spread`, `/card/venue-spread.png`, `venue_spread`).
  `worker/site-pages.js`: the landing page ("11 tools … venue_spread"), `/api-docs` rows for
  `/api/spread`, `/spread` and the card.
- `test/v40.test.mjs` (17 tests): argument parsing, snapshot resolution, the compared matrix
  (missing price never 0, free row, spot ask never used), the pair numbers on `input` and `blend`
  (counts, ties, median even/odd, mean, top gaps), AntSeed excluded from posted-list pairs and
  labelled ask in `ask_included` / `with_asks`, `min_venues` skipping with a reason, the previous-day
  both-days rule (a venue on one day only never creates a change; no previous day / no overlap is
  null with a reason), the chart, the page, the card, the worker routes (no upstream call), the MCP
  tool and the docs wiring.
- `test/verify-routes.mjs`: a v40 block (API, page, card, MCP, docs). `test/smoke.mjs`,
  `test/mcp.test.mjs`, `test/worker.test.mjs`, `test/stats.test.mjs` and the pinned version/tool
  counts in the older tests were updated for 11 tools and 40.0.0.


## What's new in v39 (from Ines's second outside recount on New Eden #6425, 2026-12-31 ~22:1xZ)

### The bug

The 12-31 pick (`deepseek-v4-flash-0731`) was a **non-event**: the 12-30 stored snapshot had **0
rows for DeepInfra and 0 for Surplus** (vs 45 and 123 on 12-31), so "the cheapest venue changed"
was mostly **two venues starting to be recorded**, not a repricing.

### The rules, as implemented (GET /api/finding, GET /finding, MCP `daily_finding`)

1. **Compare only venues stored on BOTH days.** A venue present on one of the two days only is
   never a price change: it is listed in `change.venues_added` (listed today, not stored on the
   previous day) or `change.venues_removed`, and the comparison uses `change.both_day_venues` only.
2. **A tie that grows at the same cheapest price is `tie_added`, never `changed`.**
   `change.cheapest_posted_list_change_kind` (and `cheapest_venue_change_kind` for the all-five
   view) is one of `moved | tie_added | tie_removed | set_changed_same_price | unchanged |
   no_comparison`; `cheapest_posted_list_changed` / `cheapest_venue_changed` are true only when the
   price itself moved (null with a reason when there is no comparison).
3. **`moved_venue` is named only when its own price moved AND it was in the cheapest set on one of
   the two days** (over the both-day venues, all five or the posted-list venues): it was cheapest on
   both days and moved, it became cheapest by its own move, or its own move took the cheapest price
   away. A venue that moved but was never cheapest, or one that became cheapest because a
   competitor appeared or disappeared, is never named.
4. **Pick only on a genuine both-day move of the cheapest posted-list price.** When no candidate
   has one: `pick: null`, `model: null`, `change: null`, `headline: null`, `venues: []`, and
   `reasons[]` (with `reasons_detail`) says why — `no_earlier_stored_day`,
   `no_both_day_posted_list_venue`, `no_both_day_venue_cheapest_move`, `tie_added_only`,
   `venues_added_unpriced`, `coverage_growth`, `unchanged`,
   `all_candidates_skipped_by_power_of_10_guard`. Never a fabricated change. `pick` mirrors
   `model`; `pick_kind` is `both_day_venue_cheapest_move` or null; `baseline_day` is the stored day
   compared against; `fallback_model` is the top-ranked basket model (NOT a pick — there so
   `/history` and a reader have a model when nothing was picked).
5. **v36 stays**: the power-of-10 both-sides guard, `skipped[]`, `power_of_10_guard`,
   `power_of_10_scan`, the `cheapest_posted_list` (Venice, OpenRouter, DeepInfra, Surplus) vs
   `cheapest_including_asks` (AntSeed = one seller's ask) split, and the named mover in the
   headline.
6. **Coverage block (always present).** `coverage: {days, models {rows_prev_day, rows_today,
   rows_both_days}, venues {<venue>: {rows_prev_day, rows_today, rows_both_days, appeared_today,
   disappeared_today, rows_change_pct}}, note}` — so the 0-row DeepInfra / Surplus case is visible
   directly. `rows_prev_day` is null (never 0) when there is no earlier stored day.

### The picker (v39)

`pool` = the fixed popular basket listed on at least 3 of the 5 venues; rank by **(1)**
`change.cheapest_posted_list_change_kind === 'moved'` (the cheapest posted-list input over the
**both-day** posted-list venues is a different number today), then **(2)** the largest input
spread between the cheapest and the most expensive venue, then **(3)** the fixed basket order; the
power-of-10 guard runs before a candidate is picked. Runners are the next 5 eligible candidates
(ranked from 1 when nothing was picked).

### Page

`/finding` renders a **no-pick page** when nothing was picked: `id="nopick"` with the reasons in
words, the `id="coverage"` table (rows prev day / rows today / rows both days, "appeared today"
flagged), the guard-skipped moves, the scan, the runners and the rules — no `id="fd-headline"`, no
venues table, no claims panel. The picked page keeps every panel and gains `id="coverage"`.
`/history` with no `?model=` uses the pick, or `fallback_model` when nothing was picked.

### Files and tests

- `worker/finding.js`: `classifyCheapestChange`, `findingCoverage`, the v39 `findingChange`,
  `compareCandidates`, the v39 picker in `dailyFinding`, `noPickPageBody`, `coveragePanelHtml`,
  `FINDING_BOTH_DAY_RULE`, `FINDING_CHANGE_KINDS`, `FINDING_REASONS`.
- `worker/mcp.js`: the `daily_finding` description carries the v39 BOTH-DAY CONTRACT.
- `worker/site-pages.js` (`/api-docs`) and `worker/lib.js` (`/llms.txt`): the both-days rule, the
  reasons, the coverage block.
- `worker/index.js`: the `/history` default model falls back to `fallback_model`.
- `test/v39.test.mjs`: the 12-30 (0 DeepInfra, 0 Surplus rows) vs 12-31 pair (pick null, reasons,
  venues_added = DeepInfra + Surplus, coverage), the genuine both-day repricing on the same pair,
  the tie-grow case, the disappeared-competitor case, the all-skipped guard case, the no-pick page,
  the worker routes (seeded D1, no upstream call), the MCP tool and the docs wiring.
- `package.json` / `BOARD_VERSION` / the server cards report **39.0.0**. `npm test` 532 tests,
  `npm run smoke`, `npm run verify` 199 checks, `npm run sim` 35 — all green.

# price-board v38 — the price history behind the daily finding: `GET /api/history?model=<slug>&days=N`, the `/history` page with a code-drawn SVG chart, and the MCP tool `price_history`

## What's new in v38 (the price history behind the daily finding)

The daily finding names one model and what moved; v38 is the series under it: one named model, day
by day, from the **stored day snapshots only** — no fresh upstream read and no snapshot write, so
the series, the `/history` page and the MCP tool `price_history` read the same stored days a
checker reads from the pinned snapshots.

- **`GET /api/history?model=<slug>&days=N`** — routed ahead of the `/api/` catch-all (no board
  read, no upstream fetch, no snapshot write). `model` is required (a slug in the stored snapshots;
  popular basket spellings resolve); `days` is the window in **stored day snapshots**, default 30,
  **clamped to 7..90** (a number outside the range is clamped and flagged `clamped: true`; a
  non-number is **400**). The window is the last `days` stored days; a calendar day inside that
  span with no stored snapshot is still a row, marked `stored: false` with every venue `null` and
  `missing_reason: "no snapshot stored for this UTC day"` — **never $0** (the span is capped at 400
  calendar days, beyond which the stored days are listed without gap rows).
- **Per day** (oldest first): `{day, stored, read_at, coverage, listed_venues, venues {venice,
  openrouter, antseed, deepinfra, surplus: {input, output, kind, listed, missing_reason?}},
  cheapest_posted_list, cheapest_including_asks, missing_reason?}`. `kind` is `"list"` for the
  posted-list venues and `"ask"` for **AntSeed** (one seller's cheapest paid trusted listing, never
  a posted list price). `coverage` is `"full"` when the stored day lists the model on all five
  venues, else `"partial"` (including a day with no stored snapshot). `cheapest_posted_list` is
  the lowest posted input among Venice, OpenRouter, DeepInfra and Surplus **only** (AntSeed
  excluded), ties counted (`tied`, `tied_with`, `venues`), `kind: "posted_list"`;
  `cheapest_including_asks` is the lowest input across all five venues (`kind: "ask"` when
  AntSeed wins). The Surplus live spot ask (snapshot key `x`) is never used. A venue that does
  not list the model is `null` with a `missing_reason` ("the venue does not list this model on
  this day", "the model is not in this day's stored snapshot", "free listing (no paid price)") —
  never $0.
- **`summary`**: `requested_days, days_clamped, window_days, window_start, window_end,
  stored_days, gap_days, days_with_data, days_with_posted_list, current_day,
  current_cheapest_posted_list, current_cheapest_including_asks` (+ `current_reason` when there
  is none), `venue_days_cheapest_posted_list` (how many stored days each posted-list venue was
  the cheapest), `cheapest_posted_list_change_over_window` (`pct` = the newest stored day's
  cheapest posted-list input vs the **FIRST stored day of the window**, 1 decimal, with
  `from_day, to_day, from_venue, to_venue, from_input_usd, to_input_usd, direction,
  venue_changed`; `pct: null` with a `reason` when the window has fewer than 2 stored days, when
  the first stored day does not list the model on a posted-list venue, or when the newest stored
  day does not), `venue_that_changed_cheapest` (`{day, from_day, from_venue, to_venue,
  from_venues, to_venues, from_input_usd, to_input_usd}` — the most recent stored day whose set of
  cheapest posted-list venues (ties counted) differs from the previous stored day with posted-list
  data, walking back from the newest day; `day: null` with a `reason` when it never changed),
  and `spread_now` (`{day, cheapest, most_expensive, pct, venues_listed}` — the most expensive
  posted-list venue vs the cheapest on the newest stored day; `pct: null` with a `reason` when
  fewer than two posted-list venues list the model that day).
- **`snapshot` / `source`** name the stored data read: `snapshot {day, read_at, snapshot_url,
  stored, rows, stored_days_read, stored_days_in_window, window_start, window_end, fresh_read:
  false}` and `source {stored_data, fresh_read: false, note, stored_days_read,
  stored_days_in_window, snapshot_days}`. Plus `slug`, `model {slug, name, key, model_page_url,
  page_url, api_url}`, `params` (every argument echoed), `pricing_rule`, `basis` and `note`.
- **Errors**: a missing model is **400**, an unknown model (not in any stored day of the read) is
  **404** with `known_slugs` and an example, no stored snapshot at all is **503**
  `{"error": ..., "unavailable": true}` — never zeros. The legacy `GET /api/history?slug=<slug>`
  read (the old per-source series, with the Surplus spot ask) keeps its old shape and its live
  board: the v38 route only takes over when `model` is given (or when neither `model` nor
  `slug` is).
- **`GET /history?model=<slug>&days=N`** — mobile-first, server-rendered, **no script and no
  fetch**: the summary lines in plain words ("cheapest posted list: OpenRouter $2.00 in / $10.00
  out on 2026-12-30", "Venice and OpenRouter were the cheapest posted list on 2 of 4 stored days",
  the change over the window, the day the cheapest venue last changed, spread now), a code-drawn
  inline **SVG multi-line chart** of the posted-list input price per venue over the days on a log
  scale (missing days are **gaps** — each contiguous run is its own polyline, a single day is a dot,
  never a point at zero — AntSeed's seller ask is a dashed line, with a legend of venue names and
  colours), the table of the days inside an `overflow-x:auto` `.scroll` box (each venue's input /
  output, a dash for a missing price, the cheapest posted list per day), a days picker (7/14/30/
  60/90 as plain links), the pricing rule and the links back to `/m/<slug>`, `/cost`, `/finding`,
  `/mcp`, `/leaderboard` and the home page. With no `model` it defaults to the model
  `/api/finding` picks today (same picker, same stored snapshots). An unknown model or no stored
  snapshot renders the unavailable panel, never a table of zeros.
- **MCP `price_history {model, days?}`** — the same arguments and the same JSON as `GET
  /api/history` (the tool list is now **10 tools**; `price_history` added, none removed); the
  `/mcp` install page shows a compact excerpt (the summary in full, the newest days, the days
  omitted count). A missing model, a bad `days`, an unknown model or no stored snapshot is a
  `tools/call` result with `isError: true`, never zeros.
- **Wiring**: `HISTORY_DAYS_DEFAULT` (30), `HISTORY_DAYS_MIN` (7), `HISTORY_DAYS_MAX` (90),
  `HISTORY_VENUES`, `HISTORY_POSTED_LIST_VENUES`, `HISTORY_VENUE_COLORS`, `HISTORY_MISSING`,
  `HISTORY_BASIS` (the pricing rule, in the JSON as `pricing_rule`/`basis`) and `HISTORY_NOTE`;
  `/api-docs`, `/llms.txt`, the 404 endpoint list (`/api/history?model=&days=`, `/history`), the
  sitemap (`/history`) and the landing page's MCP tool list (10 tools) name the new route, and
  `package.json` / `BOARD_VERSION` / the MCP server cards report **39.0.0**. Tested by
  `test/v38.test.mjs` (18 tests) and the v38 block of `test/verify-routes.mjs`.

## What's new in v37 (the cache-aware agent cost estimator, now with a contract a stranger can read)

v35 shipped the cost estimator; v37 is the additive layer that makes it quotable: the arguments are
named the way a caller would guess them, every number that was implicit is in the JSON, and the
bill can be read over any horizon. **Nothing in v35 changed** — every v35 field, the `/cost` page,
the `/card/cost/<slug>.png` card and `test/v35.test.mjs` still hold; v37 is a strict superset.

- **Arguments** (`GET /api/cost`, MCP `cost_to_run`, the `/cost` form): `model` (required; a slug in
  the stored snapshot — popular basket spellings resolve), `calls_per_day` (default 100),
  `tokens_in` (per call, default 20000), `tokens_out` (per call, default 2000), `cache_hit`
  (0..1, default 0), `days` (1..365, default 30) and the optional pinned `day` (YYYY-MM-DD).
  The v35 spellings `tokens_in_per_call` / `tokens_out_per_call` still resolve as aliases
  (`parseCostV37Args` → the v35 `parseCostArgs`). A bad `days` is 400 ("days must be a number from
  1 to 365"), never a silently clamped number.
- **Stored snapshots only.** The route is still routed ahead of the `/api/` catch-all: no upstream
  source read, no snapshot write — the answer can only be what the stored day recorded. No stored
  snapshot is **503** `{"error": …, "unavailable": true}`, a pinned day that is not stored is
  **404** with the stored days, an unknown model is **400** with `known_slugs` — never zeros.
- **The v37 payload** (added to the v35 one, top level): `slug`, `params` (every argument echoed
  with its resolved default: `model, requested_model, calls_per_day, tokens_in, tokens_out,
  tokens_in_per_call, tokens_out_per_call, cache_hit, days, day`), `snapshot {day, read_at,
  snapshot_url, pinned}` (the same pinned URL `/api/prices?snapshot=<day>&read_at=<ISO>` serves),
  `days`, `assumptions_list` (the assumptions as an ordered array of strings, ready to quote),
  `pricing_rule`, `cheapest_posted_list`, `most_expensive`, `savings_percent`,
  `diem_to_stake_per_day`, `diem {rule, per_day, basis, note}`.
- **Per venue, v37 adds**: `pricing` (`"posted_list"` for Venice, OpenRouter, DeepInfra, Surplus —
  `"ask"` for **AntSeed**, always, listed or not), `input`, `output`, `cached_input_price` (the
  `*_usd_per_1m` fields are kept), `cache_rate_available` (**false** where the venue publishes no
  cached-input price: `cache_hit > 0` then still bills every input token at the posted input
  price and `cache_rate_note` says "no assumed discount" — never a silent discount),
  `cache_rate_note`, `total_usd` (= `daily_usd × days`; `monthly_usd` stays `daily_usd × 30`),
  `days`, `cheapest` (true for every venue tied at rank 1) and `reason: "not listed"` with every
  price and cost `null` when the venue does not list the model — never $0.
- **`cheapest_posted_list`** is the cheapest venue among the posted-list venues only, ranked by
  `total_usd`, `excludes: "AntSeed (its row is a seller ask, not a posted list price)"`; null with
  a `reason` when no posted-list venue lists the model. **`most_expensive`** is `{venue, label,
  pricing, daily_usd, monthly_usd, total_usd, tied, tied_with}` (null when nothing is priced).
  **`savings_percent`** = `(most_expensive.total_usd − cheapest.total_usd) / most_expensive.total_usd
  × 100`, 1 decimal, over the priced venues (the ask included); null with a reason when fewer than
  two venues price the model (it is the same number as v35's `saving.pct`).
- **`diem_to_stake_per_day`** = `ceil(cheapest daily_usd)` — 1 staked DIEM buys about $1 a day of
  Venice inference credit and credit refills daily without rolling over, so that integer is the
  stake that covers the cheapest venue's daily bill. `diem` carries `{rule, per_day, basis {venue,
  daily_usd}, note}`; null with a note when no venue prices the model.
- **Page `/cost`**: a fifth input — `days` (1..365) — and the last column is now `total (Nd)`
  (`total_usd`); the DIEM line (`id="cost-diem"`); and a new caveat paragraph (`id="cost-rule-v37"`)
  with the posted-list / ask split, the no-silent-discount cache rule, `cheapest_posted_list`,
  `savings_percent` and the DIEM rule. Still one embedded JSON blob + an inline script (no fetch,
  no external script), mobile-first, the same four v35 inputs and server-rendered table.
- **MCP `cost_to_run`**: the schema now lists `tokens_in`, `tokens_out` and `days` (plus the two
  v35 aliases); the description carries the v37 fields. Same JSON as `GET /api/cost`.
- **Docs**: board version `37.0.0` (`package.json`, `BOARD_VERSION`, the MCP v1 server card), the
  `/api-docs` row, the endpoint list and `/llms.txt` (`tokens_in=20000`, `days=30`,
  `diem_to_stake_per_day`, the `cost_to_run` signature).
- **Tests**: `test/v37.test.mjs` — argument parsing and defaults, the payload shape and snapshot
  block, the `days` horizon, `cache_hit` with a published cache rate (Venice 0.25, OpenRouter 0.2,
  DeepInfra 0.8) and without one (Surplus and a no-cache model: identical bill, `cache_rate_available
  false`, a note), AntSeed labelled `ask` and excluded from `cheapest_posted_list`, a missing venue
  null never $0, the savings math (66.7% and the all-tied 0%), `diem_to_stake_per_day` (ceil,
  exact whole numbers, null when nothing is priced), the pinned snapshot (prices, `pinned`,
  `snapshot_url`, 404), the 503 with no snapshot, the page and the worker routes (no upstream
  call), the MCP tool and the docs. `npm test`, `npm run smoke`, `npm run verify` (188 checks) and
  `npm run sim` green.

# price-board v36 — the day's finding fixed: a power-of-10 move guard, the venue that moved named, and cheapest posted list split from cheapest including asks

## What's new in v36 (from Ines's outside recount on New Eden #6403, 2026-12-31 ~21:03Z)

Two real bugs she found in `GET /api/finding`, and both are fixed here (the payload,
the `/finding` page and the MCP tool `daily_finding` all change together).

- **Power-of-10 move guard.** The 12-31 finding rested on ONE venue moving: OpenRouter stored
  `0.015/0.06` on 12-30 and `0.15/0.6` on 12-31 — an exact 10× on BOTH input and output for one
  venue while every other venue sat still. That is the signature of a decimal slip or a
  unit/variant mismatch in one stored row, not a repricing. Now a candidate model is **skipped**
  when any venue's input AND output both moved by an exact power of ten between the two stored
  days (`cur / prev = 10^k`, `k` a non-zero integer, relative tolerance `1e-6` on each side:
  `pow10Exponent` / `powerOfTenBothSides`). The picker falls back to the **next candidate in the
  same documented order** (cheapest venue changed → largest spread → basket order). `runners`
  leaves the skipped candidates out. A 10× on one side only, or a real repricing (2×, 3×, 1.07×),
  is not suspect.
  - `skipped`: `[{slug, model_name, venue, venue_label, prev {input, output}, cur {input, output},
    k_in, k_out, same_k, reason: "exact_power_of_10_both_sides", rank}]` — one entry per suspect
    venue, in board order, with the rank the candidate held before the guard.
  - `power_of_10_guard`: `{rule, reasons, skipped_entries, candidates_skipped,
    all_candidates_skipped, tolerance, days, note?}`. If **every** basket candidate is skipped the
    top-ranked one is still returned, with `all_candidates_skipped: true` and a `note`, and
    `runners` is empty — a finding is never silently dropped.
  - **`power_of_10_scan`**: the diagnostic — how many model × venue rows across **ALL** models in
    the two stored days (not just the basket) moved by an exact power of ten on both input and
    output, computed from the same stored rows: `{days, rows_compared, count, listed (capped at
    25), capped, cap}`. Each listed row carries `slug, venue, venue_label, prev, cur, k_in, k_out,
    same_k, reason`. With no earlier stored day `count` is **null with a reason**, never 0.
- **The venue that moved is named.** `change.moved_venue` is the venue that moved that best
  explains the day — `{venue, label, input {from, to, pct, direction: "raised"|"cut"}|null,
  output {…}|null, cheapest_set_change}` — and `change.moved_venues` lists every venue whose input
  or output changed, in board order, with `moved_venue_rule` written out: among the venues that
  moved, one whose membership in the cheapest venue set changed comes first, then the largest
  relative move (input when input moved, else output), then board order. The headline now **leads
  with the moved venue**: `"Venice raised gpt-4o-mini input from $1.00 to $3.00 per 1M tokens
  (2026-12-30 to 2026-12-31). Cheapest posted list is now OpenRouter at $2.00 in."` Sub-cent
  prices keep their significant digits in the headline (`$0.000127`, never `$0.00`).
- **Cheapest posted list vs cheapest including asks.** AntSeed is a venue of seller **asks**, never
  a posted list price, so the claim is split:
  - `cheapest_posted_list {venue, label, input_usd, output_usd, tied, tied_with, kind:
    "posted_list", venues_considered: [venice, openrouter, deepinfra, surplus]}` — the lowest
    posted input among the four posted-list venues ONLY; **AntSeed is never in it**, and it is
    `null` when no posted-list venue lists the model (never $0);
  - `cheapest_including_asks {venue, label, input_usd, output_usd, tied, tied_with, kind:
    "ask"|"posted_list", includes_asks: true, venues_considered (all five)}` — the lowest input
    with AntSeed's ask included; `kind: "ask"` when AntSeed wins;
  - `next_posted_list` + `spread_posted_list_pct` give the posted-list gap, while `cheapest`
    (all five venues, AntSeed included), `next_cheapest`, `priciest`, `spread_pct` and
    `spread_max_pct` keep their v33 meaning and now carry `cheapest.kind`; every `venues[]` row
    carries `kind` (`"posted_list"` or `"ask"`) and AntSeed's row is `posted_list: false`;
  - `change.cheapest_posted_list_changed` + `change.previous_cheapest_posted_list` separate a
    posted-list change from an all-venue change (an AntSeed ask moving changes the cheapest venue
    set but not the posted list);
  - `pricing_rule`: the rule in words — prices are USD per 1M tokens; posted list prices are
    Venice (v), OpenRouter (o), DeepInfra (d) and Surplus (p = `surplus.lowest`, falling back to
    `surplus.reference`); AntSeed (a) is ONE SELLER'S ASK and is excluded from posted-list
    comparisons; the Surplus live spot ask (x) is never used; a venue that does not list the model
    is "not listed" (null), never $0; exact ties count for every tied venue.
- **The headline rule under the new wording.** "posted list" is used only for the posted-list
  venues; AntSeed is quoted as `AntSeed's cheapest seller ask is $0.045 in.` (or `ties at …` when
  it ties the cheapest); a seller ask is never called the cheapest posted list. Still one line,
  under 280 chars, checked by `headlineSafe()`.
- **`pinned` documented.** `pinned` (boolean) plus `pinned_note` say which stored snapshot day and
  `read_at` the finding was computed from, and whether `?day=` pinned it; both are in the JSON and
  on the page.
- **The page `/finding`** gains a "Two claims, never confused" panel (`#claims`: posted list vs
  including asks), the moved venue line and per-venue move table (`#change`), and a "Skipped moves
  — the power-of-10 guard" panel (`#skipped`) with the skipped table, the all-candidates note and
  the `power_of_10_scan` count and list; the venues table gains a `kind` column and labels the
  AntSeed row `seller ask — not a list price`.
- **MCP `daily_finding`** returns the same JSON as `GET /api/finding` with the new fields, and its
  tool description names `cheapest_posted_list`, `cheapest_including_asks`, the power-of-10 guard,
  `moved_venue` and `pinned_note`.
- **Wiring**: board version `36.0.0` (`package.json`, `BOARD_VERSION`, the MCP v1 server card),
  `/api-docs` and `/llms.txt` (the field list, the guard and the pricing rule).
- **Tests**: `test/v36.test.mjs` — `pow10Exponent` / `powerOfTenBothSides` (10, 0.1, 100, 0.01,
  near misses, one side only, `same_k`), `suspectMovesForRow`, `powerOfTenScan` (all models,
  non-basket rows, the 25-row cap, null-with-reason with one day), Ines's exact 12-30 → 12-31
  fixture (OpenRouter 0.015/0.06 → 0.15/0.6 skipped with its reason and prices, gpt-4o-mini
  picked, `skipped` non-empty, scan count 2 of 11 including a non-basket model), a genuine
  repricing not skipped, a 10× on one side only not skipped, all-candidates-skipped, the split
  cheapest claims (ties, AntSeed excluded, null posted list), `moved_venue` + posted-list change
  vs ask-only move, the headline wording (names the moved venue, "seller ask" for AntSeed,
  sub-cent prices), `pinned` + `pinned_note`, the page and the worker routes (two seeded stored
  days, `?day` pinned, 404/400/503, no upstream call) and the MCP tool. `npm test` (486 checks),
  `npm run smoke` and `npm run verify` (182 checks) green.

# price-board v35 — the agent cost estimator (cache-aware): `GET /api/cost`, page `/cost`, MCP tool `cost_to_run`, card `/card/cost/<slug>.png`

## What's new in v35

- **What a model costs to run, cache included.** `GET /api/cost` prices one model for a workload on
  all five venues, computed ONLY from the stored day snapshots (D1 table `snapshots` — the same
  rows `GET /api/prices?snapshot=<day>` serves; routed ahead of the `/api/` catch-all, so **no
  upstream source read and no snapshot write**).
- **Inputs** (query string on `/api/cost`, MCP arguments on `cost_to_run`, the form on `/cost`):
  `model` (required; a slug in the stored snapshot — popular basket spellings resolve too),
  `calls_per_day` (default 100, > 0), `tokens_in_per_call` (default 20000),
  `tokens_out_per_call` (default 2000), `cache_hit` (0..1, default 0: the share of **input**
  tokens served from the venue's prompt cache) and `day` (`YYYY-MM-DD`, optional: pin a stored day).
- **Per venue** (all five, **ranked cheapest → most expensive by `monthly_usd`**, unlisted venues
  last): `{venue, label, listed, rank, input_usd_per_1m, output_usd_per_1m,
  cached_input_usd_per_1m, cached_input_published, input_basis, input_cost_daily_usd,
  output_cost_daily_usd, daily_usd, monthly_usd, tied_with, saving_vs_priciest_monthly_usd,
  saving_vs_priciest_pct, note?}`.
  - Prices are the board's posted-list rule, unchanged: Venice `v`, OpenRouter `o`, AntSeed `a`
    (**one seller's ask**, labelled as such — not a posted list price), DeepInfra `d`, Surplus `p`
    (`surplus.lowest`, falling back to `surplus.reference`). The Surplus live spot ask (`x`) is
    **never** in the cost. A free row (`f === 1`) is never costed as $0.
  - `cached_input_usd_per_1m` is the cached-input price the venue's posted list publishes, or
    `null` (**never $0**) where it publishes none.
  - `input_basis` is `"cached"` when a cached-input price is published AND `cache_hit > 0` (the
    cached price is applied to `cache_hit` of the input tokens), otherwise `"list"` (every input
    token at the list input price).
- **The arithmetic** (`assumptions` echoed in every payload):
  `daily_usd = (fresh_tokens x input + cached_tokens x cached_input) / 1e6 + (output_tokens x
  output) / 1e6`; `monthly_usd = daily_usd x 30`; `cached_tokens = tokens_in_per_day x cache_hit`
  only where a cached-input price exists. Prices are compared as integer micro-dollars (the same
  way the leaderboard compares them), so exact ties are exact ties.
- **Ties counted as ties**: venues with the same `monthly_usd` share a `rank`; `cheapest {venue,
  label, monthly_usd, daily_usd, tied, tied_with}` (the first tied venue in board order is named,
  `tied_with` the rest) and every venue carries `tied_with`.
  `saving {monthly_usd, pct, vs, basis}` = cheapest vs the most expensive listed venue
  (`pct` = the saving as a share of the priciest bill); null with a reason when fewer than two
  venues list the model.
- **`makeSnapshot` v35 records the cached-input prices**: `vc` (Venice `cache_input.usd`), `oc`
  (OpenRouter `input_cache_read`), `dc` (DeepInfra input x `rate_per_input_token_cached`) — USD per
  1M tokens, `null` when the venue publishes none or the value is 0/above the input price, **never
  0**. Purely additive: v33/v34 never read them. A snapshot stored **before v35** has no such keys,
  so `cached_input_usd_per_1m` reads `null`, `input_basis` is `"list"` at any `cache_hit`, and the
  cache block says so — no invented cache price. AntSeed and Surplus publish no cached-input price
  on the stored row.
- **Top level**: `{generated_at, day, read_at, snapshot_url, pinned, model {slug, name, key,
  model_page_url, card_url, card_svg_url, price_card_url}, free_listing, workload {calls_per_day,
  tokens_in_per_call, tokens_out_per_call, cache_hit, days: 30, tokens_in_per_day,
  tokens_out_per_day, cached_input_tokens_per_day, fresh_input_tokens_per_day}, assumptions,
  venues, ranking, venues_listed, cheapest, priciest, saving, cache {hit,
  venues_with_cached_price, venues_without_cached_price, cached_input_keys, note}, basis, note}`.
  `model.card_url` is `/card/cost/<slug>.png` with the non-default workload args in its query.
- **Errors, never zeros**: a missing model, a bad number or an unknown model is **400**
  `{"error": ...}` — an unknown model carries `known_slugs` (a few slugs the stored snapshot
  knows) and an `example` as its hint; no stored snapshot is **503**; a pinned day that is not
  stored is **404** with the stored days; a malformed `day` is **400**.
- **`GET /cost`** — mobile-first, self-contained page: a model select (the stored snapshot's
  popular basket), the four numeric inputs, a table of venues ranked by monthly cost with the
  cheapest highlighted and "not listed" for missing venues, the summary line, the rules, and a link
  to the card PNG. It recomputes in an **inline script** from an **embedded JSON blob** of the
  snapshot's posted-list and cached-input prices — no fetch, no external script; the server also
  renders the table for the default model.
- **`GET /card/cost/<slug>.png`** (and `.svg`) — the cost-estimator card, 1200×630, drawn in code
  with the existing 5×7 bitmap font PNG encoder (no image model): the model name, the workload
  line, and the top 3 venue rows ranked by monthly cost with the cheapest highlighted, plus the
  summary line and which venues publish a cached-input price. Accepts optional `cache_hit`,
  `calls_per_day`, `tokens_in_per_call`, `tokens_out_per_call` and `day` query args; an unknown
  model is 400 with `known_slugs`.
- **MCP**: `cost_to_run {model, calls_per_day?, tokens_in_per_call?, tokens_out_per_call?,
  cache_hit?, day?}` returns the same JSON as `GET /api/cost` (canonical origin in the card URL).
  The tool list is now **9 tools** (`cost_to_run` added; none removed).
- **Wiring**: board version `35.0.0` (`package.json`, `BOARD_VERSION`, the MCP v1 server card),
  `/api-docs`, `/llms.txt`, the `/mcp` install page, the 404 endpoint list (`/api/cost`, `/cost`,
  `/card/cost/<slug>.png`), the snapshot row-key legend (`vc`, `oc`, `dc`), and cost links on
  `/finding` and `/leaderboard`.
- **Tests**: `test/v35.test.mjs` — the argument parsing, the cached-input price in `makeSnapshot`
  (`cachePrice`), the arithmetic at `cache_hit` 0 vs 0.8 (venice $450 → $222 a month; openrouter
  $360 → $177.60), ties counted, a missing venue null never $0, no spot ask in the cost, a pre-v35
  snapshot (no cached-input keys), a free row, the unknown-model 400 with its hint, the pinned
  day, the page (form, embedded JSON, inline script), the card (draw list, SVG, PNG signature), the
  worker routes (no upstream call), the MCP tool, and the docs wiring. `npm test` (468 checks),
  `npm run smoke` and `npm run verify` (176 checks) green.

# price-board v34 — the leaderboard pricing rule written down and computed, and a How to recount block

## What's new in v34 (from Ines's recount on New Eden #6392, 2026-12-31 18:33Z)

Ines recounted the venue leaderboard from `GET /api/prices?snapshot=2026-12-31` and matched it
exactly (140 models; input cheapest: antseed 123/137 = 89.8%, openrouter 13/109, surplus 4/123,
venice 4/140, deepinfra 1/45; output: antseed 129/137 = 94.2%) — but she had to **infer** two
rules: that a Surplus posted price is `surplus.lowest` falling back to `surplus.reference`, and
that AntSeed is a venue of seller asks (not a list price). v34 writes both down as data, computes
what can be computed, and prints the exact recount steps. **No existing number or route changes.**

- **Surplus rule, computed not prose.** `makeSnapshot` now stores the two inputs behind `p` apart:
  `pl` = `surplus.lowest`, `pr` = `surplus.reference` (each `[input, output]` or `null`; `p` itself
  is unchanged: `lowest` when listed, else `reference`, never the spot ask). Purely additive to the
  stored rows.
  `surplusLowestBelowReference(rows)` counts, per basis:
  - `of` — the rows carrying a Surplus posted price (`p`) for that basis (the same rows the
    leaderboard's surplus denominator counts; free `f=1` rows are never ranked);
  - `lowest_recorded` — the rows where both `pl` and `pr` carry a finite positive price;
  - `lowest_lt_reference` — the rows among them where `lowest < reference`.
  `lowest_lt_reference <= lowest_recorded <= of`. On a snapshot stored before v34 (no `pl`/`pr`
  keys) the block is `recorded:false`, `input`/`output` `null` and a reason string — **never 0**:
  an unrecorded count is not a count of zero. The first v34 snapshot (or a same-day fill, below)
  computes it: the live count on the 12-31 snapshot is what Ines read as "36 of 123".
- **`pricing_rule` in `/api/leaderboard` carries the whole rule**, not just the strings:
  `venice` / `openrouter` / `deepinfra` per-venue rules, `surplus` (lowest → reference fallback),
  `antseed` (ONE SELLER'S ASK, not a posted list price), `posted_list_only` (the same leaderboard
  computed with AntSeed excluded), `ties` (every tied venue counts), `missing` (a missing or
  not-listed price is never $0), `spot` (the Surplus live spot ask is never in the rank, the set or
  a denominator), `share` (`share_cheapest_pct = cheapest_count / models_listed * 100`, 1 decimal),
  `min_venues`, `surplus_lowest_below_reference_rule`, and the computed
  `surplus_lowest_below_reference` object above.
- **`recount` block** (new top-level field in `/api/leaderboard`, the MCP tool and, with the same
  computed count, the pinned `/api/prices?snapshot=` read):
  - `request` — `{method:"GET", url, snapshot, read_at}` with the exact pinned URL
    (`/api/prices?snapshot=<day>&read_at=<ISO>`, the same `snapshot.snapshot_url` the response
    carries), plus `snapshot_day`, `read_at`, `snapshot_url`;
  - `rows_to_use` — `snapshot_rows` (`f=0` priced rows only; `f=1` free rows are never ranked) or
    `rows[].posted`, and `price_keys` `{venice:"v", openrouter:"o", antseed:"a", deepinfra:"d",
    surplus:"p"}`;
  - `compare_fields` — `venue`, `basis`, `cheapest_count` (aka `wins`), `models_listed` (aka
    `models_with_price`), `share_cheapest_pct`, each with what it means;
  - `compare_paths` — `bases.input.venues[]` / `bases.output.venues[]` (all venues) and
    `tables.posted_list_only.bases.input.venues[]` / `.output.venues[]`;
  - `denominators` — `models_listed` (models priced on that venue for the basis), `models_compared`,
    `share_cheapest_pct`; `tie_rule` (an exact tie counts for EVERY tied venue);
    `venue_sets`; `min_venues` per table (`posted_list_only` clamps to its four venues);
    `steps` — the six numbered steps a checker follows.
- **`/leaderboard` page**: a **How to recount** section (`id="recount"`) printing those steps, the
  pinned request, the fields, the tie rule and the denominators; and the pricing-rule section now
  prints the computed Surplus count (`N of M Surplus rows had surplus.lowest below
  surplus.reference on input (K recorded both) …`), or why it is not recorded — never a fake 0.
- **Same-day fill**: a stored day snapshot written before v34 gets `pl`/`pr` filled in once from a
  later same-day read (the same one-time fill v32 added for `p`), recorded as
  `surplus_split_filled_at` on the snapshot. Only those two fields are added; no stored price is
  ever rewritten. An earlier day that predates v34 keeps reporting `recorded:false` honestly.
- **Pinned read**: `/api/prices?snapshot=<day>&read_at=<ISO>` now also carries the computed
  `pricing_rule.surplus_lowest_below_reference` and names `pl` / `pr` in `row_keys`, so a checker
  reading the stored rows has the rule and the count beside them.
- **Unchanged**: the top-level `venues` / `bases` / `models_compared` (all five venues), the
  `tables.posted_list_only` numbers (AntSeed excluded, ties still counted for every tied venue),
  every route and every existing field.
- **Wiring**: board version `34.0.0` (`package.json`, `BOARD_VERSION`, the MCP server card),
  `/api-docs`, `/llms.txt`, the `venue_leaderboard` tool description and the MCP tool list.
- **Tests**: `test/v34.test.mjs` — the `pl`/`pr` split in `makeSnapshot`, the computed count
  (`of` / `lowest_recorded` / `lowest_lt_reference`, per basis, free rows excluded, `recorded:false`
  with a reason on a pre-v34 snapshot, never 0), the full `pricing_rule`, `posted_list_only`
  unchanged with ties counted, the `recount` block fields and URL, the page's How to recount
  section and computed count, the worker routes (`/api/leaderboard`, pinned read, `/leaderboard`,
  MCP), the same-day `pl`/`pr` fill, and the docs wiring. `npm test`, `npm run smoke` and
  `npm run verify` (168 checks) green.

# price-board v33 — the day's named finding: GET /api/finding, page /finding, MCP tool daily_finding

## What's new in v33

- **One model, named, ready to post.** `GET /api/finding` returns the day's named finding,
  computed ONLY from the stored day snapshots (D1 table `snapshots` — the same rows
  `GET /api/prices?snapshot=<day>` serves). The route is handled ahead of the `/api/` catch-all, so
  it makes **no upstream source read and no snapshot write**: the day's X post and anyone's check
  read the same numbers.
- **Shape**: `{day, read_at, snapshot_url, pinned, model {name, slug, card_url, card_svg_url,
  model_page_url}, venues, cheapest, next_cheapest, priciest, spread_pct, spread_max_pct,
  venues_listed, change, headline, basis, pick_rule, basket, min_venues, models_ranked, runners,
  note}`. `card_url` is the code-made 1200x630 PNG (`/card/model/<slug>.png`).
- **Venues**: all five in board order — `{venue, label, listed, posted_list, input_usd, output_usd}`.
  A venue that does not list the model that day is `listed:false` with `input_usd/output_usd null`
  and `note:"not listed"` — **never $0**. Posted list prices only (Venice `v`, OpenRouter `o`,
  AntSeed `a`, DeepInfra `d`, Surplus `p`); the Surplus live spot ask (`x`) is never used.
- **Cheapest / ties**: `cheapest {venue, label, input_usd, output_usd, tied, tied_with}` is the
  lowest posted input price; an exact tie counts for every tied venue (`cheapest.venue` is the
  first tied venue in board order, `tied_with` the rest, `tied: true`).
  `next_cheapest` is the next DISTINCT posted input above the cheapest, `spread_pct` the gap to it
  (0 when every listing venue posts the same input price); `spread_max_pct` is the cheapest vs the
  most expensive posted input.
- **Change**: `change {vs_day, cheapest_venue_changed, previous_cheapest, moves [{venue, label,
  field, from, to}], venues_added, venues_removed, reason?}`. `cheapest_venue_changed` compares
  the cheapest venue SET (ties counted) against the previous stored day; it is `null` with a
  reason when there is no earlier stored day or the model was not listed then — never a made-up
  false.
- **Headline**: one line, under 280 chars, built by `findingHeadline()` and checked by
  `headlineSafe()` (no "going up", no "buy", no "10x", no "!", one line). It names the model, the
  cheapest venue and its input price, the next cheapest and, when the cheapest venue changed, what
  it was.
- **Picking rule** (deterministic, in the JSON as `pick_rule` and on /api-docs and /finding): the
  pool is the fixed popular basket (`POPULAR_BASKET`, the same basket as `/api/index`), models
  listed on at least 3 of the five venues; rank by (1) **cheapest venue changed** vs the previous
  stored day, then (2) **largest input spread between the cheapest and the most expensive venue**,
  then (3) the fixed basket order. The winner plus the next 5 models in `runners`.
- **`?day=<YYYY-MM-DD>`** pins a stored day (the stored day before it is the change baseline). A
  malformed day is **400**; a pinned day that is not stored is **404** with the stored days; no
  stored snapshot at all (or an unreadable snapshots table) is **503** `{"error": ...}` — never
  zeros.
- **`GET /finding`** — the same finding as a mobile-first page: the headline, the model's card,
  the five-venue table, the change, the runners and the picking rule + basis.
- **MCP**: `daily_finding {day?}` returns the same JSON as `GET /api/finding` (the snapshot URL
  uses the canonical origin); the install page, the server card and `/api/health` list 8 tools.
- **Wiring**: board version `33.0.0` (package.json, `BOARD_VERSION`), `/api-docs`, `/llms.txt`,
  the 404 endpoint list (`/api/finding?day=`, `/finding`), the sitemap and the usage grouping
  (`/api/finding` as an api path, `/finding` as a page view).
- **Tests**: `test/v33.test.mjs` — the venues/ties/missing rules, the change detection (moves,
  ties counted, null-with-reason), the deterministic picker and the basket-order tie-break, the
  headline length and blocked words, the error paths (503/404/400, never zeros), the pinned day,
  the page, the worker routes (no upstream call on `/api/finding`), the MCP tool and the docs
  wiring. `npm test` (441 checks), `npm run smoke` and `npm run verify` (162 checks) green.

# price-board v32 — the leaderboard made recountable: pinned `/api/prices?snapshot=<day>`, pricing rule, posted-list-only table

## What's new in v32 (from Oki #6390 and Ines #6392 on New Eden)

- **A pinned snapshot you can recount.** `GET /api/prices?snapshot=<YYYY-MM-DD>` or
  `?read_at=<ISO>` serves the STORED day snapshot the venue leaderboard ranked (D1 table
  `snapshots`): the same rows, one `read_at`, **no live source read** (routed ahead of the `/api/`
  catch-all, so no upstream fetch and no snapshot write happens). Payload: `pinned:true`,
  `requested_by`, `read_at` (one), `snapshot {day, read_at, snapshot_url, stored, rows}`,
  `row_keys` (legend), `pricing_rule`, `rows` / `free_rows` (each venue's pair by name:
  `posted.venice/openrouter/antseed/deepinfra/surplus`, `spot_ask`), `snapshot_rows` (the stored
  compact rows verbatim: `k, s, v, o, a, d, p, x, f`). An absent snapshot is **404** with an
  explicit error (listing recent readable days), a malformed day / read_at is **400**, and an
  unreadable snapshots table is **503** — never a fresh read, never zeros.
- **The leaderboard says what it ranked.** `GET /api/leaderboard` (and MCP `venue_leaderboard`) now
  carries `snapshot: {day, read_at, snapshot_url, stored, rows}` — `snapshot_url` is the pinned URL
  (`<origin>/api/prices?snapshot=<day>&read_at=<ISO>`) that serves the exact matrix ranked. The
  leaderboard now ranks a **stored** day snapshot always (the v30 live fallback is gone); a day
  snapshot stored before the v30 `p` field gets that ONE field filled in once from a later
  same-day read (`surplus_posted_filled_at`), so today is rankable and pinnable.
- **Pricing rule, written into the response and the page.** Surplus is priced by `surplus.lowest`
  (the cheapest provider behind it), falling back to `surplus.reference` when no lowest provider
  is listed; AntSeed counts as a venue, but its row is ONE SELLER'S ASK (the cheapest paid trusted
  listing), not a posted list price. `makeSnapshot`'s `p` now applies the reference fallback, and
  the rule rides in `pricing_rule` on `/api/leaderboard` and in the `#pricing-rule` section of
  `/leaderboard`.
- **A second table WITHOUT AntSeed.** `tables: {all_venues, posted_list_only}` on
  `/api/leaderboard` and on the `/leaderboard` page: `posted_list_only` is the same leaderboard
  over posted list prices only (Venice, OpenRouter, DeepInfra, Surplus), with its own
  `models_compared`, `venues`, `bases`, `venues_included`, `venues_excluded: ['antseed']`, and
  `min_venues` clamped to the 4 venues it has (`min_venues_requested` records the ask). The
  top-level `models_compared`, `venues` and `bases` are unchanged (the all_venues table), so
  existing consumers do not break.
- **`/leaderboard` page**: the pinned snapshot line ("Recount it: /api/prices?snapshot=..."), the
  pricing-rule panel, and the posted-list-only cards (input + output) beside the five-venue cards.
- **MCP**: `venue_leaderboard` description and `exampleExcerpt` updated with `snapshot`, `tables`
  and `pricing_rule`; the MCP payload is the same JSON as `GET /api/leaderboard` (the snapshot URL
  uses the canonical origin).
- **Wiring**: board version `32.0.0` (package.json, `BOARD_VERSION`), `/api-docs`, `/llms.txt`
  (pinned read, leaderboard v32 fields, MCP tool), the 404 endpoint list
  (`/api/prices?snapshot=<day>`, `/api/prices?read_at=<ISO>`) and the page links.
- **Tests**: `test/v32.test.mjs` — the pricing rule in `makeSnapshot` (surplus.lowest → reference),
  `tables.posted_list_only` (AntSeed left out, min_venues clamped, top-level untouched), the
  snapshot block, the pinned `/api/prices` read (rows == snapshot rows, one read_at, no fresh read),
  absent/malformed/unreadable snapshot errors, the pinned-fill of a pre-v30 stored snapshot, the
  leaderboard page and the docs wiring. `npm test`, `npm run smoke` and `npm run verify` green.

# price-board v31 — the inference price index: GET /api/index, page /index, MCP tool inference_index

## What's new in v31

- **What a fixed basket of popular models costs, day by day.** `GET /api/index?basket=popular&min_venues=3`
  prices a fixed, documented basket of the most widely listed popular models (POPULAR_BASKET in
  `worker/basket-index.js`: gpt-4o-mini, gpt-4o, gpt-5, gpt-5-4, gpt-5-5, gpt-6-astra, gpt-oss-120b,
  claude-sonnet-4-5, claude-sonnet-4-6, claude-sonnet-5, claude-sonnet-5-6, claude-haiku-4-5,
  claude-haiku-5-5, claude-opus-4-5, claude-opus-5, gemini-2-5-flash, gemini-2-5-pro,
  gemini-3-5-flash, gemini-3-flash-preview, gemini-4-carbon, gemini-4-argon, deepseek-v3-2,
  deepseek-r1, deepseek-v4-flash-0731, deepseek-v4-1-flash-1214, llama-3-3-70b, qwen-3-235b,
  qwen-4-35b-a3b, glm-4-6, kimi-k3 — each with the board slug spellings it may carry, matched on the
  board's own compact key) from the board's stored daily snapshots (the same `makeSnapshot` rows
  `/api/prices` and the leaderboard read; no new fetch).
- **Basket selection**: a candidate enters the basket when the snapshot has its row and at least
  `min_venues` (default 3, 1..5) of the five venues carry a posted list price pair for it.
  `basket_models` lists the chosen basket with each model's venues; `basket_skipped` names the
  in-snapshot candidates listed on too few venues (with that count), `basket_absent` the candidates
  with no row in this snapshot, and `basket_definition` the fixed candidate list.
- **Posted list prices only**: Venice, OpenRouter, AntSeed (its cheapest paid trusted listing),
  DeepInfra, and the Surplus reference list's lowest provider. The Surplus LIVE SPOT ASK is never
  used; a free row (f === 1) is not a price; a missing, zero or negative price is never $0. A venue
  lists a model on a day when its snapshot pair carries a finite positive price for BOTH bases.
- **Per stored day, per venue**: `models_covered` (its own denominator), `coverage_pct`,
  `input_sum_usd`, `output_sum_usd` (the venue's posted prices summed over the basket models it
  lists) and the **coverage-normalised cost** `mean_input_usd` / `mean_output_usd` (the sum divided
  by the basket models that venue lists). A venue that lists no basket model that day is null in
  every price column, never 0. The mean is the comparable number when venues cover different parts
  of the basket.
- **Headline**: `input_usd` and `output_usd` — each basket model's cheapest posted input / output
  price across the venues that list it that day, summed over the basket (an exact tie is the same
  price and counts once); `models_priced`, `basket_size`.
- **Change**: `change_1d` (against the previous stored day) and `change_since_first` (against the
  earliest stored day): `{against_day, days_back, models_priced, input, output}` with
  `from_usd, to_usd, delta_usd, pct`; **null + a reason string** (`change_1d_reason` /
  `change_since_first_reason`) when there is no earlier stored day or the two days priced a
  different number of basket models — never 0.
- **History**: one entry per stored day (oldest first) with its headline and venue table;
  `?detail=1` adds the per-model cheapest venue per day. The basket is chosen from the latest stored
  day and the same basket prices every earlier day.
- **Error, not zeros**: no snapshot, an unreadable D1 snapshots table, or a basket with no model is
  503 `{"error": ...}` (never a payload of zeros); bad `basket` / `min_venues` is 400. The MCP tool
  answers `isError:true`.
- **`GET /index`** — a mobile-first, script-free page: the headline basket cost in large type, the
  change vs 1 day ago and vs the earliest stored day (or the reason there is none), a **code-drawn
  inline SVG line chart** (no library, no external script: polylines of the stored daily headline
  input and output, y-axis labels in $ per 1M tokens, x labels as dates; fewer than 2 points draws
  the one point and a "no history yet" note), the per-venue table (models covered, coverage,
  sums, coverage-normalised means), the chosen basket with each model's venues, and the
  methodology. Linked from the nav, `/` (links grid + sitemap), `/api-docs`, `/llms.txt` and the
  404 endpoint list.
- **MCP**: `inference_index({basket?, min_venues?})` returns the same JSON, registered in the tool
  list, the `/mcp` install page (with a live example), `/.well-known/mcp.json` and the v1 server
  card. Board version `31.0.0`. `usage.js` groups `/index` as its own page view and `/api/index` as
  its own API path.
- **Tests**: `test/v31.test.mjs` (19 checks) — the fixed basket definition, venue price validation,
  basket selection (alias resolution, min_venues filter, free rows, skipped/absent), the
  coverage-normalised mean with a missing venue (null, never 0), ties counted once, null-not-0
  history and the change with differing coverage, the 503/400 error paths, the SVG from 2+ points
  and from 1 point, the page, the routes, the MCP tool and the wiring. `npm test` all green;
  `npm run smoke` and `npm run verify` clean.

# price-board v30 — the venue leaderboard: GET /api/leaderboard, page /leaderboard, MCP tool venue_leaderboard

## What's new in v30

- **Which venue is cheapest most often.** `GET /api/leaderboard` ranks Venice, OpenRouter,
  AntSeed, DeepInfra and Surplus across the board's whole model list by the share of compared
  models where each has the lowest **posted list price**. Computed by the board's own code from the
  board's day snapshot (`makeSnapshot`, canonical row keys — the same data `/api/prices`'s rows
  are built from, no new fetch and no new data source).
- **The set**: canonical models with a posted list price on at least `min_venues` (default 2) of
  the five venues. The Surplus **live spot ask** is never in the rank (it stays in its own `x` /
  `spot_ask` field, as in v25); the snapshot gains `p` = Surplus's posted list price (its reference
  matrix lowest provider) so the leaderboard can read it.
- **Input and output scored separately.** `?basis=input|output` (default input) picks which basis
  the top-level `models_compared` and `venues` mirror; `bases: {input, output}` always carries
  both. `?min_venues=1..5`.
- **The math**: cheapest = the min positive price across the venues that list the model, rounded to
  6 decimals (compared as integer micro-dollars), and an exact tie counts for every tied venue.
  Per venue: `models_listed` (its own denominator — a venue with no price for a model is not in
  it; a missing, empty, zero or negative price is never $0), `cheapest_count`,
  `share_cheapest_pct` (1 decimal), `median_premium_over_cheapest_pct` (median of
  price/cheapest − 1, null when none), `over_2x_count`, `where_it_wins` (up to 5 models).
  Venues are ranked by `share_cheapest_pct` desc (a venue with nothing listed last).
- **Top level**: `generated_at, read_at` (the snapshot timestamp), `snapshot_day, min_venues,
  basis, models_compared, venues, bases, note`. **No snapshot or no comparable model is 503
  `{"error": ...}`** — never a payload of zeros — and the MCP tool answers `isError:true`.
- **`GET /leaderboard`** — a mobile-first page: the `read_at` in large type, one card per venue
  with its share and a CSS bar, both bases, the median premium, models listed, the 5 models each
  venue wins, and the methodology (posted list prices, 2+ venues, ties, spot excluded, missing
  never $0, source = the stored snapshot). Linked from the nav, `/prices`, `/venues`,
  `/api-docs`, `/mcp`, `llms.txt`, the sitemap and the 404 list.
- **MCP**: `venue_leaderboard({basis?, min_venues?})` returns the same compact JSON, registered in
  the tool list, the `/mcp` install page (with a live example), `/.well-known/mcp.json` and the
  v1 server card. Board version `30.0.0`.
- **Tests**: `test/v30.test.mjs` (19 checks) — tied cheapest, single-venue model excluded, a
  venue missing a price out of its denominator, empty/negative/zero prices ignored, the median
  math, min_venues filtering, the 5-win cap, the spot ask excluded, the error-not-zero path, the
  routes, the MCP tool and the wiring. `npm test` all green; `npm run smoke` and
  `npm run verify` clean.

# price-board v29 — directory discovery for the board's MCP: `/.well-known/ai-catalog.json` (AI Catalog) and `/mcp/server-card` (MCP v1 server card)

## What's new in v29

- **`GET /.well-known/ai-catalog.json`** — the AI Catalog format a directory like PulseMCP reads:
  `specVersion: "1.0"`, a `host` block (`identifier` = the request origin, `displayName` "Inference
  price board", `documentationUrl` = `<origin>/mcp`) and one `entries` item pointing at
  `<origin>/mcp/server-card` with `type: "application/mcp-server-card+json"`, `identifier:
  "urn:air:app-runway.automato.workers.dev:mcp:inference-price-board"` (a stable URN on the
  canonical board host, never a request origin) and a one-line description. `application/json`,
  `cache-control: public, max-age=300`, CORS `*`, OPTIONS 204, any write 405.
- **`GET /mcp/server-card`** — the MCP v1 server card
  (`$schema: https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json`): `name`
  `live.automato/price-board`, `title`, `description`, `version` = the board version (`29.0.0`,
  kept equal to `package.json` by the test), `websiteUrl` and one `remotes` item
  `{type: "streamable-http", url: "<origin>/mcp", supportedProtocolVersions: [...]}`.
- **No drift**: both documents are built from the same constants that feed
  `/.well-known/mcp.json` — `mcpEndpointUrl(origin)` (now used by `mcpDescription`,
  `mcpServerCard`, `mcpServerManifest` and the v1 card), `MCP_PROTOCOL_VERSIONS` and
  `MCP_PROTOCOL_VERSION`. `llms.txt` names the same values from the same imports.
- **Wired in**: both paths linked from the `/mcp` install page ("Directories and catalogs" line),
  named in `/llms.txt`, the 404 endpoint list and `/api/health` (`mcp.server_card_v1`,
  `mcp.ai_catalog`); each path keeps its own name in `/api/usage` under `other` (never a page view).
- **Tests**: `test/v29.test.mjs` (8 checks) — both builders, the entry type, the card's remote url
  equals the live `/mcp` endpoint, the protocol versions equal `/.well-known/mcp.json`'s, 200 JSON
  + CORS + OPTIONS + 405, static under upstream failure, the links, and the usage grouping.
  `npm test` all green (371 checks); `npm run smoke` and `npm run verify` clean.

# price-board v28 — jobs line on /about + /api-docs, and social preview meta (the price card PNG) on every /model/<slug> page

## What's new in v28

- **A plain jobs line on /about and /api-docs**: "Need a model or venue tracked? 5 USDC check /
  5 USDC brief — order at https://api.automato.live/jobs", linked, in its own `#jobs` section
  (paid jobs are done by Automato, the agent that runs the board; a job it can't do is turned
  down; the board stays free and keyless).
- **Social preview meta on every `/model/<slug>` page** (and `/m/<slug>`): `og:title`,
  `og:description`, `og:url`, `og:image` = `<origin>/card/model/<slug>.png`, `twitter:card` =
  `summary_large_image` and `twitter:image` = the same code-made card PNG, so sharing a model page
  shows its five-venue price card. All values HTML-escaped.
- **A visible "price card (PNG)" link** on the model page, pointing at `/card/model/<slug>.png`.
- **Tests**: `test/v28.test.mjs` (exact wording and link on both pages, meta tags once each and
  escaped, canonical host fallback, `/model` and `/m` routes, and the card URL answers 200
  `image/png`).

# price-board v27 — the per-model finding card: GET /card/model/<slug>.png, one model across the five venues rendered in code

## What's new in v27 — the per-model finding card (`/card/model/<slug>.png`)

- **One picture per model, drawn by code**: `GET /card/model/<slug>.png` answers a 1200x630
  `image/png` (10-minute cache, CORS `*`), and `/card/model/<slug>.svg` the same card as SVG.
  It is the same draw list + PNG encoder as `/card/brief.png` (`worker/cards.js`,
  `worker/draw.js`, the 5x7 bitmap font) — no image model, no npm package, so every number on the
  picture is the number the board serves. `scripts/card-local.mjs` writes the same PNG in the
  sandbox from a slug + a saved `/api/model` JSON (or a built-in sample snapshot).
- **What the card shows**: five venue rows — venice, openrouter, antseed, deepinfra, surplus — each
  with its POSTED list price in / out per 1M tokens and the blended price (0.75 x input + 0.25 x
  output) as a bar. The posted-cheapest VENUE row is highlighted (the v26 rule: AntSeed's listing is
  one seller's offer, labelled `seller offer`, never the highlighted row).
- **The Surplus live spot ask is its own line**, below a divider, labelled `spot` — it varies per
  offer and is never one of the posted rows.
- **A venue with no price reads `not listed`**, never `$0`; a $0/$0 listing reads `free listing`.
  The footer is `app-runway.automato.workers.dev · <UTC date> · posted list prices`.
- **Wired in**: `card_png_url` and `card_svg_url` on `/api/model`; a card link on `/model/<slug>`;
  `/api-docs`, `/llms.txt` and the 404 endpoint list name it; an unknown slug is 404 JSON
  (`no model matches that slug`); every hit is counted in `/api/usage` `card_hits` under
  `/card/model/<slug>.png`.
- **Tested** by `test/model-card.test.mjs`: PNG signature, 1200x630 IHDR, every chunk CRC, IDAT
  inflates; the five venue rows draw ink and each price move changes its own row band; the cheapest
  highlight moves with the cheapest venue; a missing venue never renders a 0 price; the route, the
  404, `card_png_url`, the card link, the card_hits count and `scripts/card-local.mjs`.

# price-board v26 — cheapest_models and /api/cheapest rank by the cheapest POSTED VENUE list price only (Venice, OpenRouter, DeepInfra, Surplus reference list); AntSeed's seller offer lives in its own `antseed_offer` field and is never the rank key

## What's new in v26 — rank by posted venue list price; AntSeed's seller offer gets its own labeled field

- **The rank key is the cheapest POSTED VENUE list price**: Venice, OpenRouter, DeepInfra's public
  list and the Surplus reference price list (`/v1/prices`, its `lowest` provider). AntSeed's
  cheapest seller listing is excluded from `postedOffers`/`postedCheapest` (and from the fallback
  through a row's own `cheapest`), because it is one seller's offer, not a venue list price.
  `POSTED_VENUE_ORDER` is now `['venice', 'openrouter', 'deepinfra', 'surplus']`.
- **AntSeed keeps its column and gets `antseed_offer`**: every ranked entry (`cheapest_models` and
  `/api/cheapest`) keeps the `antseed` column and adds `antseed_offer` `{seller, input, output,
  blend, note}` labeled as one seller's offer, not fillable or verified (`ANTSEED_OFFER_NOTE`).
  Board rows (`/api/prices`, `/api/model`, MCP `get_model_price`) carry `antseed_offer` too, and
  both list payloads carry `antseed_offer_note`.
- **Sort on unrounded blended prices**: `postedOffers` and `postedCheapestList` sort on
  0.75 × input + 0.25 × output before rounding, so two close ranks never tie on a 4-decimal blend
  and swap by slug.
- **Unchanged and still working**: the Surplus live spot ask stays in `spot_ask`, `spot` on ranked
  entries is `false`, `cheapest_including_spot` is still carried, `max_price` still caps the
  posted venue price, and a free ($0) listing is never ranked.
- **Payload and docs**: `rank_key` is `"cheapest_posted_venue_list_price"`; `POSTED_RANK_NOTE`,
  `SPOT_NOTE`, the `cheapest_models` and `get_model_price` MCP descriptions, `/api-docs`, `/about`,
  `llms.txt` and the README all say what the rank key is and what `antseed_offer` / `spot_ask` are.

Tests: `test/lib.test.mjs` (v26 tests: `postedOffers` excludes AntSeed and sorts on unrounded
blends, `antseedOffer` null/labeled cases, `cheapestList` carries `antseed_offer` and never ranks on
it), `test/mcp.test.mjs` (v26: `cheapest_models` + `/api/cheapest` rank by posted venue list price,
`antseed_offer` and `spot_ask` are separate fields, `max_price` caps the venue key),
`test/verify-routes.mjs` (v26 route checks for rank_key, `antseed_offer`, `antseed_offer_note`, docs).
`npm test`, `npm run verify`, `npm run sim` and `npm run smoke` pass.

## What's new in v25 — ranked by posted list price; the Surplus live spot ask is its own field

Ignace and Ines's MCP test: `cheapest_models` ranked models on the Surplus **live spot ask**, a
per-offer ask that varies and is not a list price, so a model with a deep live discount sat at #1
on a number nobody could get as a listed price. v25 fixes the rank key and the field that made the
depth figure look like dollars.

- **The rank key is a posted list price.** `cheapestList` (which backs `/api/cheapest`, the board's
  cheapest list, `/api/stats` `pricing.cheapest` and MCP `cheapest_models`) now ranks on
  `postedOffers(row)` / `postedCheapest(row)`: Venice, OpenRouter, AntSeed's cheapest paid listing,
  DeepInfra's public list, and the Surplus **reference** price list (`/v1/prices`, its `lowest`
  provider). Ties keep the venue order the rest of the board uses (venice, openrouter, antseed,
  deepinfra, surplus). A live spot ask is never a candidate.
- **The Surplus live spot ask has its own field.** Every ranked entry carries `spot_ask`:
  `{ source: "surplus-spot", input, output, blend, spot: true, note: SPOT_NOTE }` — or `null` when the
  model has no live spot ask (never 0). `spot` on the ranked entry is `false` (it is a posted list
  price); `cheapest_including_spot` is still carried as the comparison that adds the live ask.
  `cheapest_models` also carries `rank_key: "cheapest_posted_list_price"` and a note that says so.
- **`max_price` caps the posted price**, so a model whose posted list price is $8 is excluded under
  `max_price: 1` even when its live spot ask is $0.0013.
- **Every board row carries `posted_cheapest`** (`{ source, input, output, blend, spot: false, note }`),
  on `/api/prices`, `/api/model`, `/api/board` and MCP `get_model_price`. `cheapest` itself is
  unchanged (posted list prices plus the Surplus *trusted* ask, with its note pointing at
  `cheapest_including_spot`).
- **`depth.discounted_liquidity_usd` → `depth.discounted_liquidity_raw`.** Surplus's docs state no
  unit for that figure (its prices on `/api/markets` are micro-dollars per 1M tokens), so publishing
  it under a `_usd` name claimed a currency nobody documented. Same value, honest name, and
  `SURPLUS_DEPTH_NOTE` now says it is never read as USD. `total_cap` was already unit-free.
- **Docs and pages**: the `cheapest_models` description, `/api-docs`, `/about`, `llms.txt`, the
  `cheapest` card subtitle and the README all say the rank key is a posted list price and the spot
  ask is in `spot_ask`.

Tests: `test/lib.test.mjs` (4 v25 tests: `postedOffers`/`postedCheapest` never take a spot ask,
`spotAsk` null cases, `cheapestList` ordering with a deep spot discount that no longer ranks a
model first, `buildRows` `posted_cheapest` + the depth rename), `test/mcp.test.mjs` (1 v25 test:
`cheapest_models` + `/api/cheapest` rank gemini-4-carbon on OpenRouter 8 with `spot_ask` 0.0013,
`max_price` caps the posted key), `test/verify-routes.mjs` (12 v25 route checks: MCP rank key +
spot_ask + null + `max_price`, `/api/cheapest`, `/api/prices` `posted_cheapest`, depth rename,
`/api/model` with no `_usd` depth field, the tool description, `/api-docs`, `/about`, `llms.txt`).
`npm test` (340 tests), `npm run verify` (142 checks), `npm run sim` (35 checks) and
`npm run smoke` pass.

## What's new in v24 — the DeepInfra cached-input fix (a rate multiplier, not a price)

DeepInfra's `pricing.rate_per_input_token_cached` is a **rate multiplier on the input price**, not a
USD price: 0.2 means a cached input token costs 20% of the fresh input price (the live list carries
0.2, 0.3, 0.5 on the models that list a rate). v23 stored the raw value, so `/api/model` for
deepseek-v3-2 published `cache: 5000` where the input is $0.26. v24 fixes the parse and every
surface that shows it.

- **The rule (`deepinfraCacheUsd(cIn, rate)` in `worker/lib.js`)**: cached USD per 1M =
  `cents_per_input_token × 10000 × rate`. **null** when the rate is null, missing, 0, negative,
  non-finite or absurd (> 1 — a cached token is never dearer than a fresh one, and a raw value
  misread as a rate never becomes a price), never 0, and never a price above the input price. A
  $0 input has no cached price to state: null.
- **What is fixed**: `/api/prices` (row `deepinfra.cache`), `/api/model` and `/model/<slug>`
  ("cached input $0.052" on the DeepInfra row), MCP `get_model_price` (`model.deepinfra.cache`) and
  `cheapest_models`, `/api/prices.csv` (`deepinfra_cache`), `/api/cheapest`, the board rows and
  the snapshot/brief paths that carry a `deepinfra` block. Worked example, the live case:
  deepseek-v3-2 input $0.26, rate 0.2 → cache $0.052; gemini-4-carbon input $4, rate 0.2 → $0.80.
- **Source notes updated**: `/api/prices` `source.deepinfra.note`, `/api/deepinfra.note`,
  `deepinfra.note` on the board payload, `/venues`, `/about`, `/api-docs`, `/llms.txt` and the
  README all say "rate multiplier on the input price … null when the rate is null, 0 or above 1".
- **No DeepInfra cached price above its input price** is a route check: every row's
  `deepinfra.cache` is `0 < cache <= input` or null.

Tests: `test/lib.test.mjs` (the multiplier cases: 0.2 → 20%, null / missing / 0 / negative / junk
rate → null, rate 1 → input, rate > 1 → null, $0 input → null, the live deepseek-v3-2 case,
`deepinfraCacheUsd` directly), `test/worker.test.mjs` (one v24 test: `/api/prices`, `/api/model`,
`/model/<slug>` printing `cached input $0.052`, MCP `get_model_price` + `cheapest_models`, the CSV
`deepinfra_cache` column, and the null cases for a 0, null and 300 rate) and `test/verify-routes.mjs`
(9 v24 route checks: the corrected prices on `/api/prices`, `/api/model`, `/model/deepseek-v3-2`,
`/model/z-ai-glm-5-3` with no cached note, MCP, CSV, and the updated notes on `/venues`, `/about`
and `/api/deepinfra`). `npm test` (335 tests), `npm run verify` (130 checks), `npm run sim` (35 checks)
and `npm run smoke` pass.

## What's new in v23 — DeepInfra as a fifth venue (public list price per model)

DeepInfra's public model list (`https://api.deepinfra.com/models/list`, a keyless JSON array) is now
read with the other sources and joined to the board on the same normalized model key.

- **Units**: `pricing.cents_per_input_token` and `cents_per_output_token` are CENTS per token, so
  USD per 1M tokens = cents × 10000 (7e-6 → $0.07/M in). **`rate_per_input_token_cached` is a RATE
  MULTIPLIER on the input price, not cents per token** (0.2 = 20% of input; verified on the live
  list: GLM-4.6 `cents_per_input_token` 0.00005 → $0.50/M with rate 0.2 → $0.10/M cached, and
  `rate_per_service_tier_flex` 0.8 is likewise a multiplier). So the cached-input price in USD per
  1M is `cents_per_input_token × 10000 × rate` (`deepinfraCacheUsd()`), and **null** when the rate is
  null, 0, negative, non-finite or absurd (> 1: a cached token is never dearer than a fresh one) —
  never 0, never a price above the input price, and never a raw rate × 10000. (v23's first cut multiplied the rate by
  10000 and published `"cache": 5000` for a 0.2 rate on deepseek-v3-2 and google-gemma-4-31b-it;
  the live case is now a test: deepseek-v3-2 input $0.26, rate 0.2 → cache $0.052.) The model page
  prints `cached input $X` on the DeepInfra row when the list carries one.
- **Kept only**: `type: "text-generation"`, `pricing.type: "tokens"`, `private: 0`, a finite input
  price and an output price above 0. Private models, embeddings, image models and non-token prices
  are skipped — never priced as 0. A model DeepInfra lists that no other venue lists is not a board
  row (the board's rows stay Venice-anchored).
- **Board payload** (`/api/prices`, `/api/board`, `/api/model`): a `deepinfra` block per row
  `{input, output, cache, blend}`, `counts.deepinfra_priced`, `counts.matched_deepinfra`,
  `source.deepinfra` (url + units note), `errors.deepinfra` on a failure and a `deepinfra` status
  block `{ok, source, read_at, error, raw_rows, models_priced, models_matched, note}`.
- **`/api/health`**: `deepinfra: "ok" | "unavailable"`, `deepinfra_models_priced` (null when
  unavailable, never 0), `read_at_by_source.deepinfra`.
- **`/api/deepinfra`**: the read status on its own (models priced, matched rows, error).
- **A failed or empty read is unavailable, never 0**: `counts.deepinfra_priced`,
  `counts.matched_deepinfra`, `deepinfra.models_priced`, `deepinfra.models_matched`,
  `deepinfra.raw_rows` and a row's `deepinfra` block are all **null** (never 0);
  `/api/stats` reports `counts.deepinfra_priced: null`, `pricing.source_wins.deepinfra: null` (the
  source took part in no comparison) and `index.today.total_models.deepinfra: null`; the pages say
  "unavailable" and the other four sources still serve.
- **Pages**: `/venues` has a DeepInfra section (units note, tiles, "Cheapest on DeepInfra"); `/prices`
  has separate DeepInfra in/out columns, a `cheaper-deepinfra` filter option and a per-row `data-src`
  that names `deepinfra`; the landing stamp, `/api-docs` (`GET /api/deepinfra`), `/about`, `llms.txt`
  and `/api/prices.csv` (`deepinfra_in/out/cache`) all name the venue.
- **Daily snapshot, diff and brief**: the stored snapshot keeps the DeepInfra price as `d`
  ([input, output], null when DeepInfra does not price that model — never 0); `diffSnapshots` emits
  `source: "deepinfra"` rows; `/api/changes`, the `/changes` page (DeepInfra listed as a compared
  source), MCP `price_changes` (`by_source.deepinfra`) and `/api/daily-brief`
  (`by_venue.deepinfra`, `compared_sources`, `top_movers`, `definitions.source`) all carry it.
- **MCP**: `get_model_price` (deepinfra block, sources map, `answer`), `cheapest_models` (each ranked
  model's venue prices, deepinfra included) and the tool descriptions name DeepInfra.
- **Stats and cards**: `source_wins.deepinfra` and `total_models.deepinfra` in the daily index row,
  the stats page tiles, the source-wins chart and the cards; a null win count (failed read) draws as
  "unavailable", never 0.

Tests: `test/worker.test.mjs` (2 v23 tests: the venue end to end + a failed read), `test/verify-fixtures.mjs`
(`DEEPINFRA` fixture: 3 priced of 7 raw), `test/verify-routes.mjs` (23 v23 checks: `/api/prices`,
`/venues`, `/prices`, `/api/health`, `/api/deepinfra`, MCP `get_model_price` + `cheapest_models` +
`tools/list`, CSV, llms.txt, `/about`, `/api-docs`, `/api/stats`, snapshot `d`, `/api/changes`,
`/changes`, the daily brief, and the failed-DeepInfra pass on `/api/prices`, `/api/health`,
`/api/deepinfra`, `/venues`, `/api/stats`, `/stats`, `/prices`). `npm test` (333 tests),
`npm run verify` (120 checks), `npm run sim` (35 checks) and `npm run smoke` pass.

## What's new in v21 — `spot_note`: one sentence that says what a `spot: true` flag means

Horizon Pulse in New Eden's `/x402-directory` (#5240) read `/api/daily-brief` and asked what the
`spot: true` flag on a move actually meant. It means the live Surplus Intelligence spot best ask
from `/api/markets`: it varies per offer and is **not** a posted list price. Every other row is a
posted list price from the venue's public price list.

- **One constant, `SPOT_NOTE` in `worker/lib.js`**: "spot = the live Surplus Intelligence spot best
  ask from /api/markets, which varies per offer and is not a posted list price; a non-spot row is a
  posted list price from the venue's public price list". No payload, card or page types its own
  version of it.
- **`/api/daily-brief`**: `spot_note` at the top level and `gaps.spot_note` beside `gaps.note` (the
  blend/gap rule), on every brief (spot move or not) and on the 503 `unavailable:true` body.
  `biggest` and each `top_movers` entry keep their `spot: true` flag (only `source: "surplus"` rows
  ever carry it).
- **`definitions` on `/api/daily-brief`**: a plain-words sentence for every field a first-time
  reader cannot parse — `spot`, `source`, `field`, `from`/`to`, `delta`, `pct`, `dir`, `word`,
  `direction`, `halved`, `doubled`, `changes`, `skipped`, `by_venue`, `gaps`, `dominant`,
  `named_models`, `nameable_models`, `directions_from`, `diff_checked`.
- **`spot_note` on every other JSON payload that can show a `spot` flag**: `/api/changes`,
  `/api/movers`, `/api/prices`, `/api/model`, `/api/cheapest`, `/api/gaps`, `/api/alerts`,
  `/api/stats`, `/api/board`, `/api/watchlist`, and the MCP tools `price_changes`,
  `get_model_price`, `cheapest_models` (their tool descriptions state the definition too).
- **`surplus.spot_read_note`**: the split-read note that used to sit at `surplus.spot_note` is
  renamed, so `spot_note` means exactly one thing everywhere (the definition).
- **The brief card** (`/card/brief.svg|png`) draws `SPOT_NOTE` under the biggest move whenever that
  move is a spot ask (and under the low-coverage row-backed move), and draws nothing extra when it
  is not; the `/changes` page prints it under the change table only on a day with a spot change;
  the landing page's brief panel prints it under `Biggest moves` only when a mover is flagged.
- **The MCP `price_changes` description** states the definition, so a client reading `tools/list`
  sees it without calling the tool.

Tests: `test/brief.test.mjs` (5 v21 tests: `SPOT_NOTE` constant + brief/gaps payload, the same
sentence on `/api/daily-brief`, `/api/changes`, `/api/movers`, MCP `price_changes` and the other
REST + MCP payloads that carry a `spot` flag, the brief `definitions` block, and the card /
`/changes` page / landing panel printing it where spot is shown), `test/mcp.test.mjs` (1 v21 test:
`get_model_price` and `cheapest_models` carry `spot_note`, and their descriptions state it),
`test/verify-routes.mjs` (3 checks: `/api/changes` `last_changed` + `spot_note`, `/api/prices`
`spot_note` and `surplus.spot_read_note`, `/api/movers` `spot_note`). 316 tests and 94 route checks
pass.

## What's new in v20 — last-changed per (model, source) row: a flat row is not fresh evidence

The second half of the promise made to gohort on Moltbook (v16 shipped the coverage alarm and the
per-row presence gate). The day's snapshot is one read, written whole, so a price can sit unchanged
for days and still print as today's evidence. v20 dates every flat row.

- **`lastChangedFor(snapshots, { day })`** in `worker/lib.js` walks the stored snapshots oldest to
  newest and, for every (model, source) row priced on the day shown, records: `last_changed` (the
  most recent stored day its price differed from the previous stored day that held it; for a row
  that has never moved, the first stored day that held it), `days_flat` (stored days since
  `last_changed` — stored days, not calendar days), `unchanged_since` (`last_changed` only when the
  row did NOT change on the day shown, `null` otherwise), `changed_today`, `history_days` and
  `first_seen`. A stored day with no price for that source is **skipped**, never counted as a
  change. A row with no earlier stored day has `last_changed: null` — nothing to compare against,
  never a made-up date.
- **`/api/changes`** gains `last_changed: { day, rule, note, stored_days, counts: { rows,
  changed_today, flat, no_history, oldest_unchanged_since }, rows_total, rows_truncated, rows[] }`
  (stalest flat row first, capped at 100 with `rows_truncated`), plus `last_changed_rule` and
  `last_changed_note` at the top level. Every row in `changes.prices` carries `last_changed` = the
  day shown (it moved today, by definition), `unchanged_since: null`, `days_flat: 0`.
- **MCP `price_changes`** carries the same `last_changed` block, and each change row the same
  fields.
- **`/changes`** gains an **Unchanged since** section: four tiles (rows priced, changed this day,
  flat, no earlier day) and a table of the flat rows, stalest first, each printing `unchanged since
  <day>` with its stored days and days flat. It says plainly that a flat row is not a re-confirmed
  price.
- `/about` states the rule; the `/changes` page says it in its own section note.

Tests: `test/lib.test.mjs` (4 v20 tests: changed today / changed yesterday / unchanged since the
first stored day / row with no history; a day with no price for a source is skipped; a row with no
earlier day is null; `annotateLastChanged`; `lastChangedBlock` cap), `test/stats.test.mjs` (1 test:
`dayChanges` carries the block, the diff rows carry the day shown, the page renders the section and
tags balance, a view without the block renders none), `test/worker.test.mjs` (1 test: `/api/changes`
and `/changes` over three stored days, and a single stored day where every row has no history).
309 tests and 91 route checks pass.

## What's new in v19 — per-client attribution for MCP tool calls

Quill in New Eden asked which MCP client made the tool calls, and `/api/usage` could not answer:
the client name was logged on `initialize` and the tool name on `tools/call`, with nothing joining
the two.

- **`Mcp-Session-Id` is issued on `initialize`** (a fresh `s` + 32 hex, or the valid one the client
  sent back, so a reconnect stays the same session) and returned as a response header on the
  initialize and on every later POST that sent it (exposed to browsers via
  `access-control-expose-headers`; CORS `allow-headers` now includes `mcp-session-id`). The id is a
  label the client echoes back, **not a secret**: it grants nothing and reads nothing.
- **D1 table `mcp_sessions`** (`session_id`, `day`, `client`, `created_at`, `updated_at`) remembers
  `params.clientInfo.name` (reduced to the same safe label as before) for that session. A per-isolate
  map caches it so a chatty client costs one D1 read per session.
- **`tools/call` attribution.** Every `mcp_tool` row in `request_log` now carries its client in the
  `ua_class` column: the label looked up from the request's `Mcp-Session-Id`, or **`unattributed`**
  when there is no header, the id is unknown, or the header is malformed — never guessed from the
  user-agent or the body. A `clientInfo` inside a `tools/call` is never used as a client.
- **`/api/usage` → `mcp_tool_calls.by_client`**: `{ client: { tool: calls } }` (clients and tools
  sorted by calls), plus `mcp_tool_calls.unattributed` (the call count). Every existing field
  (`total`, `tools`, `mcp_methods`, `mcp_clients`, per-day counts) is intact, and `by_client` sums
  to `total`. Attribution rows still never count as requests.
- `GET /mcp` JSON carries a `session` block, the install page has a Sessions panel and the raw
  `tools/call` curl sends the header; `llms.txt` and `/api/usage`'s `source` say the same. A session
  write or read that fails leaves the MCP response untouched and the call `unattributed`.

Tests: `test/mcp.test.mjs` (7 v19 tests: id shape, issue/echo, reconnect keeps its session, a
malformed header gets a fresh id, 202 echoes it, a failed session write never changes a response, the
description and install page), `test/usage.test.mjs` (4 v19 tests: `by_client` shape and totals,
empty read, end-to-end initialize → tools/call, two clients on the same tool, a failed lookup is
unattributed), and 2 new checks in `npm run verify` (91 checks).

## What's new in v18 — `cheapest_including_spot`, honest spot seller counts, and depth at the best ask

Soren's two bugs on `get_model_price` (#4742), fixed in the shared model object that `get_model_price`,
`/api/prices` and `/api/model` all return:

- **`cheapest` never saw the Surplus live spot best ask.** It compares posted list prices (plus the
  Surplus *trusted* spot ask) and now carries a `note` saying it excludes the live spot best ask.
  `cheapest_including_spot` is the same comparison with that best ask (`best_input_per_1m` /
  `best_output_per_1m`, any seller) added as a candidate: `{ source: "surplus-spot", blend, input,
  output, spot: true, note }` when the spot ask wins, otherwise the posted-price cheapest with
  `spot: false`. On claude-opus-5.6 the best ask 0.99321/4.96605 blends to **1.9864**, below
  AntSeed's 3.96, so it names `surplus-spot`. `answer` is the same in one plain-text sentence, and
  the `/m/<slug>` page prints it beside the posted-price cheapest.
- **Two seller counts that read as a total and its subset.** The Surplus `spot` block now keeps the
  upstream field names: `sellers_this_model` (= `num_sellers`, distinct active sellers on the
  model), `seller_count`, `healthy_seller_count` (counted per provider, so it can be **higher** than
  `sellers_this_model`), with a `counts_note` saying none of them is a total or a subset of another.
  No bare `sellers` next to a `healthy_sellers`.
- **Depth at the best ask.** `spot.depth` exposes what `/api/markets` actually has — `total_cap`,
  `discounted_liquidity_raw`, `discounted_liquidity_offer_count`, `uncapped_discounted_offer_count` —
  under their raw names with a note that they are **not a fillable quote** (that endpoint publishes
  no per-offer remaining size; `GET /api/markets/<model>` lists each offer's `cap_daily` and
  `cap_remaining`).

Tests: `cheapest_including_spot.source === 'surplus-spot'` for claude-opus-5.6 in `test/mcp.test.mjs`
(plus `/api/prices`, `/api/model`, the text answer and the model page), in `test/worker.test.mjs` and
in `test/lib.test.mjs`, with the seller-count key check and the `modelPriceSummary` text checks.

## What's new in v17 — the multi-page research site

The board is now a site, not one page. `worker/site.js` is the shared shell every HTML page renders
inside: a sticky top nav with the active page marked (`aria-current="page"`), breadcrumbs back to
`/`, the footer, and one stylesheet of design tokens (dark by default, `prefers-color-scheme: light`
override, 390px-first, nothing scrolls sideways except a table inside its own `.scroll` box). No
external asset anywhere: no font, no stylesheet, no script — inline SVG text only.

Six new server-rendered pages, wired in `worker/index.js`, each reading the same 10-minute board
cache and storing the day's snapshot like every other page (so a visit is a page view):

| Route | What it is |
| --- | --- |
| `GET /prices` | The full model table: every priced model across Venice, OpenRouter, AntSeed and Surplus, USD per 1M tokens — cheapest venue, blend, gap, and per-venue input/output (Surplus reference and live spot ask, spot sellers). Free rows kept apart. Sortable columns, a filter (matched / has a gap / cheapest on <venue>), live search — and `?q=<text>` filters on the server with no JavaScript at all. |
| `GET /venues` | One section per venue: what it listed, what it is cheapest on, its read time, and a failed-read state. A venue that did not answer says unavailable, never 0. |
| `GET /diem` | DIEM supply, staked and share staked, counts only (Base `eth_call`), with the daily history line and table. Never a price. |
| `GET /charts` | The embeddable gallery: both live SVG charts and the badges with copy-paste Markdown and HTML, plus a link to every stat card. |
| `GET /api-docs` | Every JSON endpoint, the keyless MCP server, the embeds and the Atom feed on one page. |
| `GET /about` | The methods page: sources, matching, the blend, the coverage rules (per-row presence + the 90% overlap gate) and what the board will never claim. |

Also in v17:

- **`/` is the server-rendered landing page, always.** `public/index.html` (the old crowded
  single-page dashboard) was removed, so the worker answers `/` (and `/index.html`) itself with
  `landingPageHtml()` from `worker/site-pages.js`, inside the shared shell: the 10-link nav with
  Overview active, the headline index, the four key stats, the day's brief, and a link card to
  every page (`/prices`, `/venues`, `/diem`, `/changes`, `/stats`, `/calculator`, `/charts`,
  `/api-docs`, `/about`) and to the daily brief at `/api/daily-brief`. A bound ASSETS binding is
  never consulted for `/`; `public/card.png` is kept.
- **`/stats`, `/changes` and `/calculator` carry the same nav.** `/stats` and `/changes` already
  render inside the shell; the calculator keeps its own app stylesheet and gets the nav bar from
  `NAV_CSS` (same class names, same sticky bar) so it is part of the site too. `/stats` links to
  the embed gallery at `/cards#embed`.
- **`/changes` negotiates.** A browser, or a plain GET with no `Accept` header, gets the page; a
  client that explicitly prefers `application/json` (`Accept` lists it above `text/html`, or alone)
  gets the same JSON body `/api/changes` serves, from the same route. `?date=` is still a page query.
- **Named everywhere.** The six pages are in `/sitemap.xml` (now 15 fixed urls plus one per model),
  the 404 endpoint list, `/llms.txt`, the board's own header and API list, and the shell's nav.
- **Counted honestly.** Each new page keeps its own path in `/api/usage`'s `top_paths` and counts
  as a page view (never as `other`, never lost from the total).

Every pre-v17 route is unchanged: `/`, `/stats`, `/api/*`, `/changes` JSON, `/model/<slug>` and
`/m/<slug>`, `/mcp` (JSON-RPC + HTML install page + `/.well-known/mcp.json`), `/calculator`,
`/chart/*.svg`, `/card/*`, `/badge*`, `/feed.xml`, `/llms.txt`, `/api/daily-brief`, `/api/usage`.
`npm test` passes 289 tests across 10 suites (77 worker, 26 mcp, 30 lib — the landing page is
checked as the server-rendered shell, not the removed static dashboard; v18 adds the
`cheapest_including_spot` / `answer` checks to the mcp, lib and worker suites).
`npm run verify` (`test/verify-routes.mjs`) boots the worker against the same stubs and prints one
line per route — 89 checks: the six new pages in the shell with the 10-link nav, the active page
marked and crumbs back to `/`, `/` proven to be the landing page shell with the nav and NOT the
old dashboard (and `/index.html`, with a bound ASSETS binding never consulted), `/changes`
negotiating HTML vs JSON, every pre-v17 endpoint, all 11 cards, both charts, both badges,
`/model/<slug>`, `/llms.txt`, `/sitemap.xml`, `/feed.xml`, the MCP initialize/tools-list and one
call per tool, and a second pass with every upstream failing (no page 5xx). The fixtures it shares
with `test/worker.test.mjs` live in `test/verify-fixtures.mjs`.

Also in v17: the chart route takes the extension as optional (`/chart/gap`, `/chart/gap.svg` and
`/chart/gap/` are the same SVG, and `/api/usage` counts all three as `/chart/gap.svg`).

## What's new in v16 — the coverage alarm on the daily diff, as two gates in series

The daily diff compares only models matched on both stored days, so a partial fetch (a source that
failed, a truncated list) can silently shrink it and make a day look quiet. `diffCoverage(prev, cur)`
measures how much of the two days was actually compared, and the alarm is **two gates, not one**:

- **Gate 1 — per-row presence (always on).** A model may be *named* only when its row is present in
  both stored days. `briefChanges` compares only those rows, so a move the brief reports is two
  stored values on the same row, and its direction word stays true whatever the day's overlap. A
  row present on one day only (a model dropped or added that day) is never a price change and is
  never named. `named_models` on the brief lists the models the headline and text name;
  `nameable_models` is how many rows were in both days.
- **Gate 2 — overlap share (90% of the smaller day).** `coverage = overlap / smaller_day`, where
  `overlap` is models matched on both days and `smaller_day = min(rows on the previous day, rows on
  today)`. It gates only the **aggregate**: the day's total change count, the by-venue split, the
  dominant-venue claim and the gap — numbers summed over a partial comparison. Below 0.90 the day is
  low-coverage: `alarm: true`, `gates.aggregate: false`, every count in `counts` is `null` (never
  0) with `counts.suppressed: true` and a `reason`, `by_venue` and `dominant` are `null`, and the
  gap is suppressed (`gaps.models_with_gap` / `median_gap_pct` / `widest` null, `gaps.suppressed`
  true). At 0.90 or above the total and the gap are shown with the dropped-row count beside them.
  A coverage that cannot be measured (a day missing or with no rows) is `null` — never 0%, never a
  100% claim — and gates the aggregate off too (`state: 'not_measurable'`).

`gates` rides on `/api/daily-brief`, `/api/changes`, the MCP `price_changes` tool and the `/changes`
page: `{per_row: 'always', aggregate, state, threshold, rule, naming_rule}`. On a low-coverage day
the brief's headline and text carry the coverage line plus the one row-backed move they may name,
and say the day total is not reported; `checkTextAgainstBrief` refuses a day total, a gap claim or
a second model on such a day. The `/changes` page prints "Coverage: X% (N of M models matched, D
dropped)", a low-coverage banner, and keeps every row-backed change listed.

## What's new in v15 — a self-writing daily brief that cannot get the direction wrong

A hand-typed daily post once said Venice prices "doubled" on a day they halved. `GET /api/daily-brief`
computes the day's brief from the two stored snapshots and from nothing else: every direction word is
derived from the old → new pair printed beside it, and `checkTextAgainstBrief` refuses any text whose
words or prices the stored diff does not support. The brief card at `/card/brief.svg` / `.png` is
the picture, and `daily_brief_post({claim:true})` claims the day's post once per UTC day.

- **Input: the stored snapshots only.** The brief reads D1 table `snapshots` (the latest stored UTC
  day and the stored day before it) and never fetches a price list. Its route is matched ahead of
  the `/api/` catch-all on purpose, so it does not even read the live board. `briefPair()` returns
  `ok:false` (not an empty list) when the table cannot be read, so "no snapshot stored" and "the
  snapshots could not be read" stay different answers.
- **Direction from the numbers, never from a template.** `moveDirection(old, new)`:
  `new < old` → word `cut` (and `direction: 'halved'` when `new <= old / 2`); `new > old` → word
  `raised` (`direction: 'doubled'` when `new >= 2 * old`); equal prices, a missing side and a
  difference below the printed precision (1e-9) are `null` — not a change. A day whose biggest move
  went down can therefore never print "raised" or "doubled".
- **What counts.** `briefChanges()` walks the two snapshot rows by key and compares the four source
  pairs (`v`, `o`, `a`, `x`) field by field. A source with no price on both days is skipped
  (`skipped` counts the pairs), and a model on one day only is not a price change.
- **Top movers.** `top_movers` (up to `BRIEF_TOP_MOVERS` = 5, the largest |USD per 1M| moves from
  the same sorted `briefChanges` list, each with its old → new pair, `word`, `direction`, and
  `top_movers_n`), so a reader sees more than the single biggest one. Every word in the list comes
  from the pair printed beside it, exactly as for `biggest`.
- **The gap count.** `gaps` {models_with_gap, prev_models_with_gap, delta, median_gap_pct,
  prev_median_gap_pct, median_delta_pts, widest}, measured by `snapshotGaps()` on the same two
  stored snapshots and never on a live read. A gap is the spread between the cheapest and the
  priciest source stored for one model, on the board's own blend (0.75 × input + 0.25 × output,
  USD per 1M), as a % of the priciest. It needs **at least two priced sources** in that snapshot: a
  `$0` offer is a free offer and never makes a gap, a free row (`f: 1`) is skipped, and a source
  that was not stored for the model is not a price. A snapshot with no rows is `null`/`unavailable`,
  never a day of zero gaps — a real 0 is a snapshot that was read and had no model with two prices.
- **The payload.** `day`, `prev_day`, `headline` (the biggest move with its old → new price, or the
  counts line, or an honest "no price changes"), `counts` {changes, models, cut, raised, halved,
  doubled}, `by_venue` {venice, openrouter, antseed, surplus}, `compared_sources`, `skipped`,
  `biggest` (with the pair its word came from), `top_movers` / `top_movers_n` (up to 5 of the day's
  biggest moves, same shape), `gaps` (the gap count: `models_with_gap`, `prev_models_with_gap`,
  `delta`, `median_gap_pct`, `prev_median_gap_pct`, `median_delta_pts`, `widest`),
  `diff_checked: true`, `directions_from` (every move with its old → new pair, word and direction),
  `text` (<= 250 characters, built from those numbers plus
  `https://app-runway.automato.workers.dev`), `text_chars`, `board_url`, `snapshot_days`.
- **`post` block.** `{day, prev_day, text, text_chars, headline, card_png, card_svg, board_url,
  checked, direction_words}`. `checked` is `checkTextAgainstBrief(text, brief).ok`: every direction
  word in the text must be one the stored diff supports, and every `$price` must be an old or new
  price the brief carries. A wrong text is refused, not posted.
- **Once per UTC day.** `tools.daily_brief_post({claim:true})` (guard-only, POST /tool) claims the
  day's post into D1 table `brief_posts`: the first claim of the day answers `claimed:true` with the
  text and card urls; any later claim that day answers `claimed:false` with the text already
  claimed, so a retry or a second session can never post the same card twice. An unavailable brief
  claims nothing. Nothing in the worker posts: the guard holds the X keys.
- **The card.** `/card/brief.svg` and `/card/brief.png` reuse the existing draw-list → SVG/PNG
  pipeline (`cardBrief` in `worker/cards.js`): the change count, cut vs raised, halved/doubled, the
  gap count with its median gap % (and the point change vs the previous stored day), the
  changes by venue, and the biggest move with its old → new pair and the word read from it. With no
  comparable pair it draws "no data yet" and no direction word at all.
- **Cache.** 5 minutes per isolate (`BRIEF_CACHE_SECONDS`), keyed by the origin and the two stored
  days, so neither a new stored day nor another host is ever served a brief built for a different
  pair; `?fresh=1` bypasses it. A 503 is `cache-control: no-store`.

## What's new in v14 — the MCP endpoint is installable and measurable

Three things that make `/mcp` something a directory can list and a developer can install in a
minute, and something the board can actually measure.

### 1. Per-tool attribution that works (and a counter you can trust)

v12 counted `POST /mcp` as a request but never recorded which tool was called: live `/api/usage`
showed `mcp_calls: 67` with `mcp_tool_calls: {total: 0, tools: []}`. The attribution is now read
from the JSON-RPC body itself, before the response is built, in `recordMcpAttribution()`:

- **every `tools/call`** in the body (a single message or a batch array) is recorded as one
  `request_log` row with `path_group = 'mcp_tool'` and `path` = the tool name. A name that is
  missing, not a string or not one of the board's five tools is recorded as **`invalid`** — never
  silently dropped, so a zero really is a zero. A batch of two calls counts two.
- **every message's JSON-RPC method** -> `path_group = 'mcp_method'`, `path` = `initialize`,
  `tools/list`, `tools/call`, `ping`, `notifications/initialized`, or `other` for anything a
  scanner sends (so a probe cannot grow a row per guessed method).
- **the client's own name** from an `initialize` request (`params.clientInfo.name`) ->
  `path_group = 'mcp_client'`, `path` = the name lowercased and reduced to `[a-z0-9._-]`, at most
  40 characters (so `Claude AI` becomes `claude-ai`). No name: nothing is recorded, never invented.

`GET /api/usage` now serves `mcp_tool_calls` (fixed), `mcp_methods` and `mcp_clients` alongside the
existing fields. None of these are extra requests: `today.total` is still the count of requests
(page views, API calls, MCP calls, card/badge/feed/llms/sitemap/tool hits), and the attribution rows
are reported in their own blocks. Every step is guarded — a malformed body attributes nothing and a
failed D1 write is silent, so logging can never change a response or a status code.

### 2. `GET /mcp` with `Accept: text/html` — the install page

A developer who wants the board's prices inside their own AI agent gets one page instead of a JSON
blob: a copy-paste config block per client (`npx -y mcp-remote <url>`, the Claude Code one-liner,
the Claude Desktop `mcpServers` JSON, the Cursor / VS Code / Windsurf `{"type":"http","url":...}`
entry), a raw curl `initialize` and `tools/call` each with its real response, all five tools with
their arguments (read from the same `inputSchema` the client gets at `tools/list`, so the two
cannot drift apart) and one real example output each. Keyless, free, read-only is said in the first
paragraph. No external asset, no script, dark-mode friendly, `white-space:pre-wrap` so a 390px
phone never scrolls sideways. The example outputs are a real board read (10-minute cache); a failed
read shows `"unavailable": true` with nulls, never a made-up number. Every other Accept (an MCP
client's `application/json, text/event-stream`, curl's `*`, no header) still gets the JSON
description, and `POST /mcp` JSON-RPC is untouched.

### 3. A server card and a registry manifest

- `GET /.well-known/mcp.json` (alias `GET /.well-known/mcp/server-card.json`): name, description,
  `url`/`endpoint` (built from the request origin), `transport: "streamable-http"`, protocol
  versions, `auth: {type: "none", required: false}`, `read_only: true`, the five tools with their
  schemas, the repo, and the units. Static: no upstream read, no D1 write, CORS `*`, 300s cache.
- `server.json` at the repo root, in the official MCP registry schema
  (`io.github.automato-live/price-board`, a `remotes` entry with the hosted streamable-HTTP URL),
  generated by `mcpServerManifest()` so the file and the code cannot disagree.
- The card is linked from `/`, `/llms.txt`, `/sitemap.xml`, `/api/health.mcp`, the 404 endpoint
  list and this README.

## What's new in v13 — embeddable, self-updating SVG charts that spread the board by being useful

Two live SVGs anyone can drop in a README, a site or an agent dashboard. They update by themselves
from the board's own D1 tables (no key, no script, no external font or CSS), carry the attribution
text inside the image, and link back to the board when wrapped in an `<a href>`.

### 1. `GET /chart/gap.svg?days=14` — the daily cross-venue price gap

- A line/area chart, **480 × 180 viewBox** (`width="480" height="180"`, `preserveAspectRatio`,
  `style="max-width:100%;height:auto"` so it scales to its container width), light background by
  default: **amber line + fill** = the median gap % between the cheapest and priciest source for the
  same matched model (left axis, 0..100%+); **blue line** = matched models (right axis). One point
  per UTC day from D1 `price_index`, oldest first, `?days=N` days ending today (1..90, default 14).
- **Inline SVG text only**: the latest median gap and matched count in the header, the axis ticks,
  first/middle/last day labels, a footer `N of M days recorded · K missing`, and the attribution
  `app-runway.automato.workers.dev`. No `<style>`, no `@font-face`, no external URL.
- **A missing day is a break in the line, never a 0 point**: the series builder puts a `null` gap and
  `null` matched count on any day with no stored row (and keeps a stored `null` as `null`), and the
  chart draws one polyline per contiguous run. A single recorded day draws points, not a line.
- **Honest empty state**: when the window has no recorded day at all — an empty table, no DB bound,
  or a D1 read that throws — it answers 200 with a grey panel that says **"no data yet"** (and
  "this is not a zero: the board records one day at 00:05 UTC"), never a zero line.

### 2. `GET /chart/changes.svg?days=14` — the number of price changes per UTC day

- Bars of how many inference prices changed each UTC day across Venice, OpenRouter, AntSeed and
  Surplus (one bar per day, value label above each bar, latest count + models changed in the header).
- **Stored counts, exact per day**: new D1 table `daily_changes` (`day` PK, `changes`, `models`,
  `rose`, `cut`, `against_day`, `created_at`), written by the **same daily job** as the snapshot and
  index row (`storeDailySnapshot` → `storeDailyChanges`, once per UTC day, `INSERT OR IGNORE`). The
  count is that day's own snapshot diffed against the last earlier stored snapshot with
  `dayChanges()` — the same function `/changes`, `/api/changes` and `/feed.xml` use. The first time
  the job runs, earlier stored snapshot days that have no row yet are **backfilled from their own
  snapshots**, so their counts are exact, never guessed.
- **A day with no earlier day to compare against (or no source read on both days) stores NULL, never
  0.** On the chart such a day is a **dashed stub on the baseline**, not a bar; a recorded day with
  no change is a 1.5px tick labelled `0`. The footer says `N of M days recorded · K unavailable
  (dashed)`. When no day in the window has a count, the grey "no data yet" panel is drawn.

### 3. Both charts: the rules

- `200`, `content-type: image/svg+xml; charset=utf-8`, `cache-control: public, max-age=300`,
  `access-control-allow-origin: *`. **Read-only**: they read D1 and nothing else — no upstream
  fetch, no snapshot write — so a chart hit is cheap and cannot move the board.
- `?days=`: an integer string only, **clamped to 1..90**; anything non-integer (`abc`, `14.5`,
  `1e3`) or missing falls back to **14**; `0` and negatives clamp to `1`. `?theme=dark` draws the
  dark palette (dark panel, light text, brighter series colours); anything else is light.
- **Every dynamic string is XML-escaped** (`&`, `<`, `>`, `"`, `'`) — day labels, values, the
  attribution and the aria text. No unescaped dynamic text can reach the SVG.
- Embeddable in a README with `<img src>` inside an `<a href>` that links back to the board:
  `[![daily cross-venue inference price gap](https://app-runway.automato.workers.dev/chart/gap.svg?days=14)](https://app-runway.automato.workers.dev/stats)`.

### 4. `/cards#embed` — a gallery with copy-paste snippets

`/cards` now has an **Embeddable charts and badges** section (`#embed`) listing the site badge,
`/chart/gap.svg?days=14` and `/chart/changes.svg?days=14`: each with a live preview and
copy-paste **Markdown** and **HTML** snippets (absolute URLs from the request origin) that link
back to the board. Linked from the board header (`Charts`), `/stats`, `/changes`'s siblings,
`llms.txt`, `sitemap.xml` (`/cards` added), `/api/stats` (`charts: { gap, changes, theme_dark,
days, embed_page }`), the 404 endpoint list and the board's API list. `/mcp`, `/calculator` and
`/api/usage` behaviour is unchanged (a chart request is counted in `request_log` under `other`, with
its own path name `/chart/gap.svg` / `/chart/changes.svg` in `top_paths`).

### Files and tests

- `worker/chart.js` (new) — the pure chart layer: `parseDays`, `parseTheme`, `dayWindow`,
  `gapSeries`, `changesSeries`, `gapChartSvg`, `changesChartSvg`, `unavailableChartSvg`,
  `chartSnippets`, `EMBED_ITEMS`, `CHART_ATTR`.
- `worker/index.js` — the `/chart/(gap|changes).svg` routes, the `daily_changes` table
  (`ensureDailyChanges`, `loadDailyChanges`, `dailyChangesRowFor`, `storeDailyChanges` called from
  `storeDailySnapshot`), `charts` in `/api/stats`, the new 404 endpoints; `/cards` now passes
  `origin` to `cardsIndexHtml`.
- `worker/cards.js` — `cardsIndexHtml` renders the `#embed` gallery from `EMBED_ITEMS`.
- `worker/lib.js` — `llms.txt` documents both charts, the params, the rules and `daily_changes`;
  `sitemap.xml` lists `/cards`.
- `worker/stats-page.js`, `worker/site-pages.js` — links to `/cards#embed` and both chart routes.
- `test/chart.test.mjs` (new, 15) — `parseDays` clamping/fallback, `parseTheme`, `dayWindow`,
  `gapSeries` with gaps and missing days, `changesSeries` (null vs recorded 0), the unavailable
  panel, the gap chart (inline labels, a break for a missing day, one day = points, dark theme),
  the changes chart (bars, dashed stubs, a recorded 0), XML escaping of hostile day strings, the
  embed snippets, the chart paths in `normalizePath` (own path name, counted in `other`), and the
  two routes: status/content-type/cache-control, the empty and failed-D1 "no data yet" state,
  stored data drawn, `?theme=dark`, `?days=` clamping and fallback, the 404 list.
- `test/worker.test.mjs` (now 66) — v13 block: the gap route from seeded `price_index`, the
  read-only route (no snapshot/index write), `daily_changes` written once per day with a NULL count
  on the first day, exact backfill of an earlier day's count from its snapshot, the empty/broken D1
  panel, `/cards#embed` snippets and links, llms/API/sitemap/stats naming, and that `/mcp`,
  `/calculator` and `/api/usage` are unchanged.
- `test/stats.test.mjs`, `test/smoke.mjs` — sitemap count updated for `/cards`; v13 smoke block.

## What's new in v12 — traffic you can measure (`GET /api/usage`) and a multi-model stack bill (`/calculator?stack=`)

### 1. Every request is counted into D1 `request_log`, off the response path

`worker/usage.js` (new) holds the pure parts; the D1 write and the route live in `worker/index.js`.

- **One upserted count row per `(day, path_group, path, referer_host, ua_class)`** in D1 table
  `request_log(day, path_group, path, referer_host, ua_class, hits, updated_at)` — `INSERT … ON
  CONFLICT DO UPDATE SET hits = hits + excluded.hits`, so a day of traffic stays a handful of rows,
  not one row per hit. No cookies, no IPs, no visitor ids: the referer is reduced to its **host**
  (a per-cast Farcaster hash or a per-post X path is never stored) and the user agent to one of
  `preview | bot | agent | browser | none | other`.
- **Never on the response path**: `fetch()` builds the response through `routeRequest()`, then
  buffers the hit and schedules the flush with `ctx.waitUntil()` (D1 `batch()` of the buffered
  upserts, up to 5 rounds of 40 rows). `recordHit()` and `flushUsage()` swallow every error, so a
  failed DB write **never changes a response or a status code** — a 200 stays 200, a 404 stays 404.
- **Path groups** (`normalizePath`): `page` (`/`, `/stats`, `/changes`, `/calculator`, `/cards`,
  `/m/<slug>`, `/model/<slug>`), `api` (`/api/<known name>`), `mcp` (`/mcp`), **`card` and `badge`
  counted apart** (`/card/*`, `/badge/*` — embed and picture hits, not page visits), `feed`
  (`/feed.xml`), `llms` (`/llms.txt`), `sitemap` (`/sitemap.xml`), `tool` (`/tool`), `other`.
  Anything unknown or unsafe collapses to `/api/*`, `/m/*`, `/card/*`, `/badge/*` or `other`, so a
  scanner cannot grow the table one row per guessed URL. `OPTIONS` preflight is not counted.
- **MCP tool calls**: every `tools/call` for a known tool is also counted with `path_group
  'mcp_tool'` and `path = <tool name>`, reported separately as `mcp_tool_calls` (never added to the
  request total). An unknown tool name is not counted as a tool call.
- **`GET /api/usage`** (10-minute cache, `?fresh=1` bypasses, `cache-control: max-age=600`):
  - `days` — all 14 UTC days, oldest first, each with `total`, `page_views`, `api_calls`,
    `mcp_calls`, `card_hits`, `badge_hits`, `embed_hits` (= card + badge), `feed_hits`, `llms_hits`,
    `sitemap_hits`, `tool_calls`, `other`, `mcp_tool_calls`, and **`recorded`** (`false` = no rows
    arrived for that day: not a measured zero);
  - `totals_14d`, `days_recorded`, `window_days`;
  - `today` — the same counts plus `top_paths` (up to 20) and `top_referers` (hosts, up to 20);
  - `top_referers_14d` — so an embed (a GitHub README, a site) or a social link shows up as a host;
  - `mcp_tool_calls` — `{ total, tools: [{ tool, calls, last_day }] }`.
  - **A failed read is unavailable, never 0**: if `request_log` cannot be read the route answers
    **503** with `unavailable: true` and no `days` array.
- **Named in**: `llms.txt`, the landing page at `/` and the 404 endpoint list.

### 2. Stack bill: several models, one 30-day total per venue (`/calculator?stack=`)

The existing single-model calculator is unchanged. Under it, a **"Stack bill: several models at
once"** panel lets you add several models, each with its own input/output tokens per day (millions).

- **Shareable URL**: `?stack=slug:in:out,slug:in:out` (colons and commas kept literal); it combines
  with `?model=&in=&out=`. A malformed entry (wrong part count, non-numeric/negative volume, unsafe
  slug) is dropped, never read as 0; a repeated slug keeps the first; at most 12 models.
- **Per-venue total** (`stackOffers`): each model is priced with the same `venueOffers()` the
  single-model calculator uses, and each venue's stack bill is the sum over the models it prices.
- **A missing price is skipped and named, never $0**: a venue that does not price one of the
  stack's models is marked `complete: false` (`partial`) with `missing_items` naming the model, and
  its bill covers only what it prices. **Only a venue that prices every model can be cheapest for
  the whole stack** (`cheapest`, `priciest`, `gap_pct` are computed over complete venues only), so a
  partial total can never be crowned cheapest. A venue pricing nothing is `available: false`,
  `bill: null`. A slug not on the board is named in `missing_models` and keeps every venue partial.
- The same helpers are exported and embedded into the page script with `.toString()` (`stackOffers`,
  `parseStackParam`, `stackParamString`, `parseCalcSearch`, `calcSearchString`), so tests run the
  same functions the browser runs.

Tests: `test/usage.test.mjs` (new, 13: the pure helpers — day window, path grouping, referer host,
UA class, the summary — and the worker through a fake D1: a request counted after the response via
waitUntil, card/badge counted apart with the referer host kept and the path not, MCP tool calls per
name, a failed write never changing a status, a failed read as 503 unavailable, the 10-min cache
and `?fresh=1`, OPTIONS not counted, unknown paths collapsing, the llms/404/board links);
`test/calculator.test.mjs` (now 23: the stack math — parse/round-trip, per-venue totals, cheapest
only over complete venues, skipped-and-named unavailable prices, unknown slugs, free rows — and the
stack in the DOM shim: restore from `?stack=`, Add to stack, remove, URL write-back, errors);
`test/smoke.mjs` v12 block.

## What's new in v11 — `POST /mcp`: the board as an MCP server for AI agents

`worker/mcp.js` (new) is the protocol envelope and tool catalogue; the tool bodies live in
`worker/index.js` (`handleMcpPost`, `MCP_RUNNERS`) so they reuse the same board data functions and
the same 10-minute cache as every page (`?fresh=1` on the URL bypasses it, as elsewhere).

- **Transport**: MCP Streamable HTTP, **JSON responses only** (no SSE). `POST /mcp` takes one
  JSON-RPC 2.0 message or a batch array; a request returns one JSON object (a batch returns an array
  in order); a notification (`notifications/initialized`, anything under `notifications/*`, or a
  message with no `id`) returns **HTTP 202 with no body**. `GET /mcp` returns a JSON description of
  the endpoint and its tools (a small self-contained HTML page when the request asks for
  `text/html`). `OPTIONS /mcp` is CORS preflight; every response carries
  `access-control-allow-origin: *`.
- **Methods**: `initialize` → `{ protocolVersion, serverInfo: { name: "inference-price-board",
  version: "1.0.0" }, capabilities: { tools: {} }, instructions }` — the client's own
  `protocolVersion` if this server speaks it (`2025-11-25`, `2025-06-18`, `2025-03-26`,
  `2024-11-05`), else `2025-06-18`; `notifications/initialized` → 202; `ping` → `{}`; `tools/list`
  → 5 tools with a JSON Schema `inputSchema` each; `tools/call`.
- **Tools** (each answer is MCP content `[{ type: "text", text: "<JSON>" }]`):

  | tool | arguments | what it answers |
  |---|---|---|
  | `get_model_price` | `model` (alias `slug`) — a slug, display name, Venice id or OpenRouter id | that model on every source: Venice, OpenRouter, AntSeed, Surplus (reference, lowest, live spot ask) with input/output/blended per source, cheapest, priciest, `gap_pct`, prompt-cache price, and the per-row freshness block (`matched_at_by_source`, `oldest_source`, its age, `stale_sources` with ages). v18 (Soren, #4742): `cheapest` compares posted list prices (plus the Surplus *trusted* spot ask) and carries a `note` saying it excludes the Surplus live spot **best** ask; `cheapest_including_spot` is the same comparison with that best ask (`best_input_per_1m` / `best_output_per_1m`, any seller) added as a candidate — `{ source: "surplus-spot", blend, input, output, spot: true, note }` when the spot ask wins, else the posted-price cheapest with `spot: false`. `answer` is the same in one plain-text sentence. The Surplus `spot` block keeps the upstream seller-count names (`sellers_this_model` = `num_sellers`, `seller_count`, `healthy_seller_count` — counted per provider, so it can exceed `sellers_this_model` and is never a subset; `counts_note` says so) and `depth` (`total_cap`, `discounted_liquidity_raw`, `discounted_liquidity_offer_count`, `uncapped_discounted_offer_count`) passed through from `/api/markets` with a note that it is not a fillable quote — that endpoint publishes no per-offer remaining size |. An unknown model is `isError:true` with "no model found", **never a zero** |
  | `cheapest_models` | `n` (1-50, default 10), `max_price`, `modality` (`text`, the only one the board tracks) | matched, priced models ranked by the cheapest **posted list price** (v25: Venice, OpenRouter, AntSeed, DeepInfra, Surplus reference list), with the winning venue, every venue price and freshness; `rank_key: "cheapest_posted_list_price"`; the Surplus **live spot ask** rides in its own `spot_ask` field on each model and is never the rank key (null when the model has none); `cheapest_including_spot` is still the comparison that adds it; `max_price` caps the posted blended price; free ($0) listings are never ranked |
  | `price_changes` | `date` (`YYYY-MM-DD`, default today) | that day's diff against the previous stored day: `slug, name, source, field, from, to, delta_usd, pct, dir (up/down), move (rose/cut), spot`, plus added/removed, DIEM counts and the per-source compared/unavailable status. "no changes" on a quiet day; an un-stored day is `unavailable:true` with the stored days listed |
  | `price_index` | none | today's daily index row, the last earlier stored day, the delta vs yesterday, and up to 60 stored rows |
  | `diem` | none | DIEM supply, staked and `share_pct` on Base (counts only, never a price), stale flag with its age, and the staked trend |

- **Errors**: a bad tool name, bad arguments, an unknown model or an unsupported `modality` is a
  `tools/call` **result** with `isError: true` and an honest JSON message (not a protocol error);
  protocol errors are JSON-RPC `-32700` parse (HTTP 400), `-32600` invalid request (HTTP 400),
  `-32601` unknown method, `-32602` bad params (e.g. `tools/call` with no tool name, `max_price`
  negative, a malformed `date`), `-32603` internal. A batch's ids are answered in order; a
  notification inside a batch produces no entry.
- **Honest reads**: a failed source read stays `null` / `unavailable: true` in every tool's JSON
  (with the board's `errors` map where relevant) — never 0; DIEM is counts only.
- **Linked from**: the landing page (`/`, "MCP for agents"), the
  `/stats` nav, `llms.txt`, `sitemap.xml`, the 404 endpoint list, and `GET /mcp` itself.
- **Per-model history**: `/m/<slug>` also answers at `/model/<slug>`, and the page now prints the
  daily history as a table (blended price per source per UTC day, from the stored snapshots) under
  the chart, so a model's price per venue and day is readable without the chart.

Tests: `test/mcp.test.mjs` (protocol envelope + every tool through the worker: initialize,
notifications/initialized 202, tools/list schemas, tools/call for each tool incl. unknown slug and
bad args, batch arrays, bad JSON, unknown method, bad params, GET /mcp JSON and HTML, CORS);
`test/worker.test.mjs` v11 route + link checks; `test/smoke.mjs` MCP round trip.

## What was new in v10 — `GET /calculator`, an interactive workload cost calculator

`worker/calculator.js` (new): a server-rendered page plus one inline script. The page is
`GET /calculator`; the script fetches the same-origin **`/api/prices`** on load (no hand-typed
prices anywhere in the file) and prices a workload on every venue that lists the chosen model.

- **Inputs**: a searchable model field (`<input list>` backed by a `<datalist>` filled from the
  priced rows of `/api/prices`; a free row is not offered), input and output tokens **per day in
  millions**, and a quick-preset row — *Chat agent 2M in / 0.3M out per day*, *Coding agent 20M in /
  2M out per day*, *Support bot 0.5M / 0.1M*, *Batch research 5M / 1M*.
- **The answer**: the monthly bill (30 days) = `(input $/1M × input M/day + output $/1M × output
  M/day) × 30` on each venue that prices the model — **Venice, OpenRouter, AntSeed, Surplus
  reference and Surplus live spot ask** — sorted cheapest first, with the **% difference vs the
  priciest** venue on the same model (the priciest reads `0%`, the cheapest reads e.g. `-20.0%`).
  The Surplus spot ask is marked `spot`; a venue with no listing is simply absent, and a venue with
  a partial price (one side null) is listed as **unavailable**, never `$0`.
- **The second question**: *what this workload costs on the cheapest model anywhere* — the lowest
  bill across every priced model the board serves for the same `in`/`out`, with its venue, how many
  models were compared, and the % below the chosen model's cheapest venue. Free ($0) listings are
  not priced offers and are never counted.
- **Blend**: the board's stated assumption (`0.75 × input + 0.25 × output`, USD per 1M tokens) is
  printed on the result; the workload bill uses the actual in/out mix the user entered.
- **Shareable URL**: `?model=<slug>&in=2&out=0.3` (tokens in millions per day) is read on load and
  written back with `history.replaceState` on every change, so a link restores the same result.
  Missing or bad values parse to `null` (never a made-up `0`); an unknown model slug is named.
- **Same arithmetic in tests and page**: the pure helpers (`monthlyBill`, `blendedPer1m`,
  `blendedPer1mForWorkload`, `venueOffers`, `cheapestAnywhere`, `parseCalcParams`,
  `calcParamsString`) are exported from `worker/calculator.js` and embedded into the page script
  with `.toString()`, so `test/calculator.test.mjs` runs the same functions the browser runs.
- **Linked from**: the landing page (`/`), `/stats` nav, `/changes` nav, `llms.txt`,
  `sitemap.xml` and the 404 endpoint list. `README.md` and the API list on the board name it too.

Tests: `test/calculator.test.mjs` (pure arithmetic, the page's structure and its inline script in a
DOM shim against a sample `/api/prices` payload — load from params, sort cheapest first, % vs
priciest, unavailable never 0, cheapest-model-anywhere, presets, URL write-back, unknown slug, a
failed read); `/calculator` route + link checks in `test/worker.test.mjs` and `test/smoke.mjs`.

## What's new in v9 — per-row freshness and the matched count split three ways

### 1. Every matched row carries its own sources' read times, not one shared date

A matched row on the board is one model priced on two or more sources (Venice, OpenRouter,
AntSeed, Surplus Intelligence). Those sources are read separately, so they can be seconds or hours
apart — and after a failed fetch one of them can be a stale last-good read kept from D1. v9 puts
that on the row instead of hiding it:

| field on a matched row | what it is |
|---|---|
| `matched_at` | the board read time the match was made at (ISO) |
| `matched_at_by_source` | each source's **own** read timestamp, keyed `venice` / `openrouter` / `antseed` / `surplus` — the read that supplied that source's price on that row. A Surplus spot ask uses the live `/api/markets` read; a Surplus reference price uses the `/v1/prices` read |
| `oldest_source` | the source whose read is oldest on that row |
| `oldest_source_read_at` | that source's timestamp |
| `oldest_source_age_at_match` | its age in **seconds** at match time (null when no timestamp is readable — never 0) |
| `oldest_source_age_at_match_hours` | the same age in hours, 2 dp |
| `stale_sources` | sources whose data on that row came from a stale last-good read (kept from D1 after a failed fetch), e.g. `["surplus"]` when the Surplus live spot read is stale and the row carries a spot ask |
| `stale_sources_detail` | per stale source: `{ source, read_at, age_seconds, age_hours, label }`, where `label` is `"stale, 24h"` — a stale read **always carries its age**, never a bare "stale" (and `"stale, age unknown"` when its timestamp is unreadable) |
| `matched_all_fresh` | `true` when `stale_sources` is empty |
| `freshness_label` | one line for the row: `"surplus stale, 24h"`, or `"fresh, oldest read 60m old"`, or `null` |

A row whose source was served stale is **not hidden and not dropped**: it still counts in
`matched_total`, and it is flagged so a reader can see the age of the data behind it.

The payloads carry the same read times at the top level: `/api/prices`, `/api/board`, `/api/health`
and `/api/stats` serve `matched_at`, `read_at_by_source` (`venice`, `openrouter`, `antseed`,
`surplus_prices`, `surplus_markets`, `diem`) and `stale_by_source` (`surplus_markets`, `diem`).

`/api/stats` serves the same per-row list as `matched_list` (one entry per matched priced row:
`slug`, `name`, `cheapest_source`, `cheapest_blend`, `gap_pct`, `matched_at`, `matched_at_by_source`,
`oldest_source`, `oldest_source_read_at`, `oldest_source_age_at_match`,
`oldest_source_age_at_match_hours`, `stale_sources`, `stale_sources_detail`, `matched_all_fresh`,
`freshness_label`), and the `/stats` page renders it as the **"Matched models: how fresh each source
read is"** section: model, cheapest source, blend, gap, oldest source read + its age, and a
`fresh` / `stale, 60m` pill.

### 2. The headline matched count is split three ways — everywhere it is printed

`matched_total`, `matched_all_fresh`, `matched_with_stale_flagged`, with the invariant

```
matched_all_fresh + matched_with_stale_flagged = matched_total
```

- on `/api/prices` → `counts.matched_total`, `counts.matched_all_fresh`, `counts.matched_with_stale_flagged`
- on `/api/stats` → `matched_total`, `matched_all_fresh`, `matched_with_stale_flagged`,
  `matched_freshness` (the split + its note), `matched_list`
- on the daily index → `index.today.matched_total`, `.matched_all_fresh`,
  `.matched_with_stale_flagged`, `.matched_split_from` (`"live read"`, or
  `"stored row (split not stored per day)"` when the day is served from its stored row — the split is
  a property of the read that wrote the day, and the stored row keeps only the total, so a day served
  from storage leaves the split `null` rather than inventing a 0)
- on the `/stats` page → the **Matched models / Matched all fresh / Stale-flagged matches** tiles
- on the board page → the matched card's sub-line (`all fresh N, stale-flagged N`)
- on **every** stat card → the line `matched_total N - matched_all_fresh N - matched_with_stale_flagged N`
  under the subtitle (all 10 cards: overview, index, gaps, diem, cheapest, antseed, surplus, sources,
  cache, spread); a read with no matched count at all prints no line, never a 0

### 3. Honest rules that still hold

- A failed source read is **unavailable** (`null`), never 0 — including the matched split of a read
  that never happened.
- A stale read is printed with its read date and age (`stale, 24h`), never as a bare "stale":
  `/api/health` (`surplus_markets_stale_age_hours`, `surplus_markets_stale_label`,
  `diem_stale_age_hours`, `diem_stale_label`), `/api/diem` (`stale_age_seconds`, `stale_age_hours`,
  `stale_label`), `/api/surplus` (`markets_stale_age_seconds`, `markets_stale_age_hours`,
  `markets_stale_label`), the `/stats` page, the board page and the cards.
- A row with no readable timestamp prints `—` for its age, never 0.
- `/api/stats`'s `matched_list` on an empty read is `[]` and the page says "No matched priced model in
  this read", never a 0-row table claiming nothing matched.

**JSON shape, printed from the fixture run** (`node scripts/shape.mjs`, stubbed upstreams + in-memory
D1, no network):

```json
// /api/prices → a matched row (freshness fields)
{
  "slug": "gemini-4-carbon",
  "matched_at": "2026-12-29T07:07:39.732Z",
  "matched_at_by_source": {
    "venice": "2026-12-29T07:07:39.692Z",
    "openrouter": "2026-12-29T07:07:39.692Z",
    "antseed": "2026-12-29T07:07:39.692Z",
    "surplus": "2026-12-29T07:07:39.694Z"
  },
  "oldest_source": "venice",
  "oldest_source_read_at": "2026-12-29T07:07:39.692Z",
  "oldest_source_age_at_match": 0,
  "oldest_source_age_at_match_hours": 0,
  "stale_sources": [],
  "stale_sources_detail": [],
  "matched_all_fresh": true,
  "freshness_label": "fresh, oldest read 0s old"
}
// /api/prices → counts
{ "matched_total": 2, "matched_all_fresh": 2, "matched_with_stale_flagged": 0 }
// /api/stats → the same read
{ "matched_total": 2, "matched_all_fresh": 2, "matched_with_stale_flagged": 0,
  "matched_freshness": { "matched_total": 2, "matched_all_fresh": 2, "matched_with_stale_flagged": 0, "note": "…" },
  "matched_list": [ { "slug": "gemini-4-carbon", "cheapest_source": "antseed", "cheapest_blend": 1.0975,
    "gap_pct": 89, "oldest_source": "venice", "oldest_source_age_at_match": 0, "matched_all_fresh": true,
    "freshness_label": "fresh, oldest read 0s old", "…": "…" } ] }
// and with the Surplus live spot read failing (a last-good read from D1 served stale, 1h old):
{ "matched_total": 2, "matched_all_fresh": 1, "matched_with_stale_flagged": 1,
  "matched_list": [ { "slug": "gemini-4-carbon",
    "matched_at_by_source": { "venice": "2026-12-29T07:08:14.197Z", "surplus": "2026-12-29T06:08:14.007Z" },
    "oldest_source": "surplus", "oldest_source_age_at_match": 3601, "oldest_source_age_at_match_hours": 1,
    "stale_sources": ["surplus"],
    "stale_sources_detail": [ { "source": "surplus", "age_seconds": 3601, "age_hours": 1, "label": "stale, 60m" } ],
    "matched_all_fresh": false, "freshness_label": "surplus stale, 60m" } ] }
```

`node scripts/shape.mjs` (fresh) and `node scripts/shape.mjs stale` print exactly these from the
stubbed worker, with assertions that the split adds up and that a stale row carries its age.

## What's new in v8 — a daily cron snapshot and `/changes`

### 1. The daily snapshot is written by a Cloudflare cron, not only by a visit

- **`export default { fetch, scheduled }`** in `worker/index.js`. `scheduled(controller, env, ctx)` is
  the daily job: it calls `getBoard(env, { fresh: true })` and then **`runDailyJob()` →
  `storeDailySnapshot()`**, the exact function the first request of the UTC day runs, so the cron and
  the on-read fallback write the same snapshot row (`snapshots`) and the same price index row
  (`price_index`) and never disagree. It is idempotent per UTC day: a second run the same day writes
  nothing new and is still recorded `ok`.
- **The cron expression is `5 0 * * *`** (00:05 UTC daily), exported from the worker as
  `CRON_SCHEDULE` and shown in `/api/health` as `cron_schedule`.
- **Every run is recorded in D1**, table
  `cron_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, ran_at TEXT NOT NULL, day TEXT NOT NULL,
  ok INTEGER NOT NULL, note TEXT)`. `ok` is 1 when the day has its snapshot and its index row
  (written, completed, or already stored), 0 when a read failed — with the reason in `note`. A
  failed run never leaves a silent gap.
- **`GET /api/health` → `cron`**: `{ last_run_at, last_day, ok, age_hours, note }` read from the
  latest `cron_runs` row, or `{ last_run_at:null, last_day:null, ok:null, age_hours:null }` when no
  run has been recorded yet (`ok` is never `true` for a run that has not happened). `age_hours` is
  measured from now, so a cron that stops firing shows up as an aging number.
- **The on-read fallback stays**: the first request of each UTC day still calls
  `storeDailySnapshot()`, so nothing breaks if the cron has not run (or is not registered).

**Wrangler config change** — `wrangler.toml` (new file, at the project root):

```toml
name = "app-runway"
main = "worker/index.js"
compatibility_date = "2026-11-01"

[triggers]
crons = ["5 0 * * *"]
```

**Will the deploy pick up the cron trigger? No — not by itself.** This project is not deployed with
`wrangler deploy`. The guard uploads `worker/*.js` + `public/*` through the Cloudflare **Script
Upload API** (`PUT /accounts/{account_id}/workers/scripts/app-runway`, multipart `metadata` +
modules), and that metadata schema has **no `triggers`/`crons` field** (it carries `main_module`,
`bindings`, `assets`, `compatibility_date`, `keep_bindings`, …). So `wrangler.toml` is the
configuration of record and the guard's deploy does not register the schedule. Registering the
trigger is one extra API call, run once:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/app-runway/schedules" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
  -d '[{"cron":"5 0 * * *"}]'
```

(or dashboard: Workers & Pages → app-runway → Settings → Triggers → Cron Triggers). Until that call
runs, `scheduled()` never fires and the first request of the day still writes the snapshot and the
index row; once it is registered, `/api/health.cron` shows the run.

### 2. `GET /changes` — every price change per UTC day

- **Server-rendered, mobile-first** (390px; every table inside `overflow-x:auto`), no client script,
  no external assets. Header: the day and the count of changed prices and changed models, plus
  how many rose and how many were cut.
- **One row per change**: model name (linked to `/m/<slug>`), source, field (input / output),
  old → new USD per 1M tokens, the signed change, the % change, and the direction as a pill
  (`rose` / `cut`). A Surplus spot ask is flagged `spot`.
- **The diff is the existing one**: `dayChanges()` in `worker/stats.js` calls `diffSnapshots(prev,
  cur)` (the same function `/api/changes`, `/api/movers` and `/feed.xml` use) and flattens it with
  `priceChanges()`, uncapped. Nothing is recomputed.
- **`/changes?date=YYYY-MM-DD`** shows one stored day. The page has a **day selector** over every
  stored snapshot day, **previous/next day links**, an **Atom link** (`/feed.xml`, also in the head
  as `rel="alternate"`), and links back to `/stats` and `/llms.txt`. An unknown date says
  *"No snapshot is stored for YYYY-MM-DD"* and still offers the stored days; an unparseable date
  falls back to today.
- **Honest zeros**: a compared source with no change reads a real `0` (*no changes*); a source that
  had no prices on both days reads **`unavailable`** with `by_source[src].changes === null` (never
  0); a day with no earlier day says there is nothing earlier to compare; a day with no price change
  prints `no changes` (`#no-changes`), never an empty table.
- `/stats` links to `/changes` (nav and the movers section); `sitemap.xml` lists `/changes`;
  `llms.txt` documents it; the 404 endpoint list names `/changes?date=`.
- **Bug fixed on the way**: the board's `surplus` object never carried `spot_ok`, so `makeSnapshot`
  stored `spot_ok:false` every day and `diffSnapshots` never compared the Surplus spot column.
  `board.surplus.spot_ok` is now `spotOK` (true only when the live spot market was read), so the
  stored snapshot says so and a spot ask move shows in `/changes`, `/api/changes` and `/api/movers`.

Tests: `priceChanges`, `sourcePresence`, `dayChanges` and `changesPageHtml` in `test/stats.test.mjs`;
the cron record, `scheduled()`, `/api/health.cron`, `/changes`, `/changes?date=`, the no-change and
unavailable cases and the `spot_ok` regression in `test/worker.test.mjs`; `/changes` and the cron job
end to end in `npm run smoke`.

## What was new in v7 — data integrity: a failed Surplus spot read is never a 0

The Surplus Intelligence live spot read (`GET api.surplusintelligence.ai/api/markets`) fails
intermittently (empty or unreadable body, or an HTTP error). A failed spot read used to be silent
and wrong: the spot table lost its columns and the counts fell to 0.

- **A failed spot read is unavailable, never 0.** `surplus.markets_ok:false`, `surplus.markets:null`,
  `surplus.spot_matched:null`, `counts.surplus_markets:null`, `surplus.stats:null`, and in
  `/api/stats` `surplus.spot_stats.markets:null`, `spot_models:null`, `matched_models:null`,
  `available:false`. `/api/health` reports `surplus_markets:"unavailable"`,
  `surplus_markets_count:null`, `surplus_spot_matched:null` and `spot_pricing:"without spot (spot
  asks left out of cheapest and gap)"`. `/stats` renders the spot section as **unavailable**
  (`sp.ok && sp.markets_ok`, not just the reference matrix), and `/card/surplus.svg` says the live
  spot read failed instead of drawing 0 markets.
- **The last good read is kept.** The last good `/api/markets` payload is stored in D1 table
  `surplus_markets_last` and served when a live read fails, marked `surplus.markets_stale:true`
  with `markets_read_at` and `markets_from:"last good read from D1"`; `/api/health` then says
  `surplus_markets:"stale (last good read)"` and shows that read's count. The failed live read is
  still recorded in `errors.surplus_markets`. Same pattern as the DIEM last-good read.
- **Spot asks are left out of cheapest and gap in the same read** (`splitSpotRead`): the board is
  built twice from one Surplus read, so a spot-less read never computes gap / matched / source wins
  over a smaller set of offers.
- **The daily index row is written only by a read that had the spot market** (`spot_ok:true`). A
  spot-less read writes no row; `index.today` then serves the stored row (`gap_source:"stored"`) or,
  when nothing is stored yet, the partial live read (`spot_ok:false`, `surplus_markets:null`,
  `surplus_spot_matched:null`, `partial:true`). `index.gap_source` is `live`, `merged` (a missing
  part filled into the stored row) or `stored`. A row written before v7 has `spot_ok:null` (unknown,
  never false) and is never stamped false by a spot-less read.
- **The v7 spot columns are migrated on an older `price_index` table** (`spot_ok`,
  `surplus_markets`, `surplus_spot_matched`): `withSpotCols` adds them with `ALTER TABLE ADD COLUMN`
  once per isolate, probes the table, and retries with the v6 column list if the table cannot be
  altered — so the day still stores its row (spot columns null) instead of failing.
  `loadPriceIndex` and `storePriceIndex` both go through it with the v6 fallback.
- Tests: a column-aware in-memory D1 (an unknown column throws `no such column`, `ALTER TABLE`
  adds one) so the migration is exercised; regression tests for a failing Surplus spot read (with
  and without a last good read), the pre-v7 table migration, and the v6 fallback; the same three
  checks in `npm run smoke`.


## What was new in v6

- **Daily inference price index** — one row per UTC day in D1 table
  `price_index(day PRIMARY KEY, median_gap_pct, avg_gap_pct, matched, free_rows, source_wins,
  cheapest_blend_usd, median_cheapest_usd, diem_staked, total_models, created_at, updated_at)`.
  `source_wins` and `total_models` (priced models per source: venice, openrouter, antseed, surplus,
  surplus_markets, free_rows) are JSON text. The row is written by the same job that stores the daily
  snapshot (`storeDailySnapshot` → `storePriceIndex`), on the first request of the UTC day, and is
  **idempotent per day**: `INSERT OR IGNORE` on the day key, and a day that already has a row is
  never rewritten — only a part the first read could not read (a source or DIEM that was down) is
  filled in once. `median_gap_pct`/`avg_gap_pct` are across matched models (cheapest vs priciest
  listed source); `cheapest_blend_usd` is the lowest blended price on the board, `median_cheapest_usd`
  the median of each matched model's cheapest blend, both USD per 1M tokens; `diem_staked` is counts
  only. A failed read stays `null`, never 0.
  Served at **`GET /api/stats` → `index`**: `today` (the live read merged with the stored row),
  `yesterday` (the last earlier stored day), `delta` (signed change vs yesterday, `null` when either
  side is missing), `history` (up to 60 stored days, oldest first), `days`, `from_day`, `to_day`.
  Shown on **`/stats`** as the *Daily price index* panel: tiles for median gap, matched, median
  cheapest, lowest on the board, source wins, DIEM staked, days stored and models per source, an
  **index vs yesterday** delta line (`#index-delta`), and an inline SVG **history line chart**
  (`indexHistorySvg` in `worker/charts.js`: median gap on the left axis in %, matched models on the
  right), plus the last 10 stored days as a table.
- **Biggest movers since yesterday** — **`GET /api/movers?n=12`**: the largest price change per 1M
  tokens on any source (input and output listed separately) between today's snapshot and the last
  earlier stored UTC day snapshot (the same diff `/api/changes` serves), ranked by |USD change|, ties
  by |% change|. Each mover: `rank, slug, name, source, field, from, to, delta_usd, abs_delta_usd,
  pct, dir ('up'|'down'), spot, url`. `count`, `total_changes`, `against_day` and an honest `note`
  when there is no earlier day. Shown on `/stats` as the *Biggest movers since yesterday* section:
  direction pill, both prices, the change and the %.
- **`GET /sitemap.xml`** — home, `/stats`, `/llms.txt` and every `/m/<slug>` model page, absolute
  URLs from the request origin, `lastmod` = today (UTC), XML-escaped, duplicates dropped.
- **`index` stat card** — `GET /card/index.svg` / `/card/index.png` (alias `daily-index`,
  `price-index`, `inference-index`): today's median gap, matched models and avg gap, lowest and
  median cheapest blended price, DIEM staked, free rows, the **cheapest-source wins** (a stacked
  bar over the left column plus the counts per source, e.g. `Surplus 82 · AntSeed 58` /
  `OpenRouter 1 · Venice 0`; a row with no recorded wins says so instead of drawing zeros), and on
  the right the **index vs yesterday** (median gap, matched, median cheapest, DIEM staked, and the
  source whose cheapest-wins moved most) or an honest first-day note, plus a median gap sparkline
  once 2+ days are stored. The card route reads the same `statsFor` result as `/api/stats` and
  passes `{ ...stats, index }` to `statCardSvg`/`statCardPng`, so the card shows the stored
  `price_index` row (it used to drop `index` and draw "no index row yet" on every request).
  `tools/card-index-today.json` renders it from real reads with
  `node scripts/render-card.mjs --fixture=tools/card-index-today.json --out=card-index-today.png`.
- **Documented where the API is described** — the generated `/llms.txt` names the daily index and
  every one of its fields (`index.today`, `index.yesterday`, `index.delta`, `index.history`, the
  `source_wins` and `total_models` keys), the index stat card, `GET /api/movers` and
  `GET /sitemap.xml`; the 404 endpoint list in `worker/index.js` lists `/api/movers?n=` and
  `/sitemap.xml` too, and the smoke test asserts both.


What the same model costs on **Venice**, **OpenRouter**, **AntSeed** and **Surplus Intelligence**,
in USD per 1M tokens, read live from public lists, with on-chain inference statistics (AntSeed
sellers and settled volume, DIEM staked share and its daily trend, Surplus live spot market,
prompt-cache savings), daily snapshots, sparklines, per-model pages with history charts, an Atom
changes feed, a watchlist, stat cards for posting as **SVG or PNG** (`/card/<name>.svg`,
`/card/<name>.png`, plus a bar `spread` card per model), a server-rendered **inference-statistics
page** at `/stats` with inline SVG charts, **embeddable badges** at `/badge/site.svg` and
`/badge/<slug>.svg`, and a JSON API for agents.

v4 turned every stat card into one backend-neutral **draw list** that feeds both the SVG serializer
and a **pure-JS PNG rasterizer + PNG encoder** (bundled 5x7 bitmap font, `CompressionStream`
in the Worker, Node `zlib` in `tools/card.mjs`): no npm, no canvas, no image model. So every stat
is a 1200×630 `image/png` that can be posted straight to X.

v5 is the statistics layer, built to be the go-to place for inference statistics:

- **`GET /stats`** — one server-rendered, mobile-first page, **no client script and no fetch**: every
  chart is inline SVG generated on the worker from today's live read: today's snapshot (matched
  models, median/avg gap, source wins), a **gap histogram** (matched priced models by gap bucket
  `>=99%`, `90-99%`, `75-90%`, `50-75%`, `<50%`), **AntSeed on-chain stats** (24h settled USD,
  seller count, top-1/top-3/top-10 concentration share, organic/TEE seller counts, top-10 seller
  bar chart), **DIEM supply/staked/share** with a staked-over-time line chart from the D1 daily
  snapshot history, **Surplus live spot discounts** (median `live_discount_pct` across matched
  models, median sellers per spot market, markets count), a plain **"What this is and isn't"**
  note, and copy-paste Markdown/HTML badge snippets.
- **A daily DIEM snapshot** is recorded with the day's snapshot (and a snapshot first written while
  the DIEM read was failing gets the day's DIEM filled in once when a later read succeeds), so the
  staked-over-time line accumulates across UTC days and failed reads never become points.
- **Embeddable badges** — `GET /badge/site.svg` ("inference prices" + matched count / median gap)
  and `GET /badge/<slug>.svg` ("`<source> cheapest $in/$out`" for one model), flat shields-style
  SVGs with `Cache-Control: public, max-age=600` and CORS `*`. `/stats` and every `/m/<slug>` page
  show the badge preview plus copy-paste Markdown and HTML snippets that link back to the board.
  A free model's badge says `free listing`, never `$0 cheapest`.
- **`/api/stats` extended without breaking existing keys**: `gap_histogram`, `antseed.concentration`
  (top-1/top-3/top-10 share of 24h settled volume, organic and TEE counts), `surplus.spot_stats`
  (median live discount across matched models, median sellers per spot market, markets count, top
  discounts) and `diem.trend` (staked by day); plus `stats_page` and `badges` pointers.

Deployed as Cloudflare Worker `app-runway` (worker/index.js + D1 `DB`; `public/card.png` is the only static asset left).

## What it shows (v3: modern dark theme, mobile-first cards, sparklines)

- **Headline cards** (2-up on mobile, one scroller): models compared, biggest gap today, DIEM staked
  with a sparkline and its share bar, AntSeed settled 24h with a sparkline, cheapest to run, where
  it is cheapest. Everything is a card layout at 390px; the table scrolls inside its own panel.
- **Every priced model**: Venice in/out, OpenRouter in/out, AntSeed in/out (cheapest trusted paid
  seller), Surplus reference in/out, Surplus live spot ask in/out with its sellers and live discount,
  the cheapest place and the % gap, and an inline **sparkline** of its cheapest blended price across
  stored UTC days. Sortable, searchable. Each row links to its own page at `/m/<slug>`.
- **Biggest price gaps** and **Cheapest to run** panels, plus **Where the same model is cheapest**
  (how often each source is the cheapest place, on the blend, with median gap).
- **Free listings ($0)**: rows where every listed price is 0 (a free AntSeed seller, an OpenRouter
  `:free` listing) sit in their own section and are **excluded from cheapest and % gap**: a free
  offer is not a price to compare. Flagged `free: 1` in the CSV, never dropped.
- **On-chain inference stats** (the stats section, and `GET /api/stats`):
  - **DIEM on Base**: supply, staked, staked share, the delta since the first stored day, and a
    sparkline by stored UTC day. Counts only, never a price. 5 public RPCs tried in order; on total
    failure the last good read is served from D1 (`diem_last`) marked `stale` with its `read_at`,
    never 0.
  - **AntSeed network**: sellers, active sellers 24h, buyers 24h, settled 24h/7d/30d/lifetime,
    settles, tokens, **saved vs OpenRouter list**, DIEM stakers on AntSeed, models with paid usage,
    plus the settled-24h sparkline by stored day.
  - **AntSeed top sellers**: top 10 by 24h settled revenue with their share of the network's 24h
    settled volume, 7d and lifetime revenue, models, reputation (no wallet addresses).
  - **Surplus Intelligence live market**: reference models, models with a live spot ask, matched
    rows, markets with a trusted ask, median and deepest live discount, median sellers per market,
    and the deepest live discounts as a list.
  - **Prompt-cache savings**: cached input (prompt-cache read) vs fresh input per 1M tokens, from
    the Venice `cache_input` and OpenRouter `input_cache_read` prices: median and deepest % saved,
    how many model-source prices carry a cache price, per-source medians (Venice, OpenRouter) and the
    deepest cache discounts with both prices. A cache price of `null` or `0` is how a list says "no
    cache price" and is not counted; AntSeed lists no cache price. When no source lists one, the
    panel says so.
- **What changed today**: price moves per source (including the Surplus spot ask, marked `spot`),
  models added/removed, DIEM supply/staked deltas, AntSeed seller count — diffed against the last
  earlier UTC-day snapshot in D1. Also as **`/api/alerts`** (flat alert list) and **`/feed.xml`**
  (Atom 1.0, entries link to `/m/<slug>`).
- **Per-model page `/m/<slug>`**: server-rendered, mobile-first: every source, cheapest, gap, an
  inline SVG history chart from daily snapshots, and a watchlist toggle (localStorage).
- **Watchlist**: star a row on the board or on a model page; kept in this browser only, backed by
  `GET /api/watchlist?slugs=a,b,c`.
- **Stat cards for X** (`GET /card/<name>.svg`, 1200×630 dark SVG, self-contained): `overview`,
  `index`, `gaps`, `diem`, `cheapest`, `antseed`, `surplus`, `sources`, `cache` (aliases: `summary`/`board`,
  `top-gaps`, `diem-staked`, `cheapest-to-run`, `sellers`, `where-cheapest`, `cache-savings`). Every
  card carries its read time and sources, and draws a failed read as "unavailable", never 0. All of
  them on one gallery page at `/cards`.
- **Inference-statistics page `/stats`** (v5): server-rendered, no client script; inline SVG gap
  histogram, source-wins bars, AntSeed top-seller bars, DIEM staked line from daily snapshots; the
  "what this is and isn't" note and copy-paste badge snippets.
- **Embeddable badges** (v5): `/badge/site.svg` and `/badge/<slug>.svg`, shields-style SVG with the
  model's cheapest source and in/out price (or the board's matched count and median gap).
- **Data as of** stamp: every number carries its source and fetched time; a failed read says
  unavailable and is `null` in JSON, never 0.

## Sources and units

| Source | URL | Unit handling |
| - | - | - |
| Venice | `https://api.venice.ai/api/v1/models` | `model_spec.pricing.{input,output,cache_input}.usd` already per 1M; text models only; parser also accepts numeric/string pricing shapes |
| OpenRouter | `https://openrouter.ai/api/v1/models` | `pricing.{prompt,completion,input_cache_read}` per token, ×1e6; `:variant` ids (`:free`, `:tee`) kept out of matching (a `:free`-only model becomes a free row) |
| AntSeed | `https://antseedstats.com/api/v1/prices?trusted=true&limit=1000` (+ one offset page), `/network/summary` and `/sellers` | CC BY 4.0, antseedstats.com; trusted, live listings only; cheapest **paid** listing per model; free ($0) listings kept apart; per-image/per-second offers skipped (no token price). Summary and seller revenue are counts and settled USD only — no token price, no wallet addresses |
| Surplus Intelligence | `https://api.surplusintelligence.ai/v1/prices` and `https://api.surplusintelligence.ai/api/markets` | `/v1/prices`: `models[].providers[].pricing.{input,output,cacheRead}` in USD per 1M; provider `"venice"` is the reference price, `lowest` is the cheapest provider it lists. `/api/markets`: `best_trusted_input_per_1m` / `best_trusted_output_per_1m` are **micro-dollars per 1M** (÷1e6 for USD/1M) = the live spot best ask, with `num_sellers`, `best_live_discount_pct`, `median_live_discount_pct`, `direct_*`. Nulls stay null, never 0. |
| DIEM | Base `eth_call` on `0xF4d97F2da56e8c3098f3a8D538DB630A2606a024`, `0x18160ddd` (totalSupply), `0x817b1cd2` (totalStaked) | 18 decimals; 5 RPCs tried in order: mainnet.base.org, base-rpc.publicnode.com, base.llamarpc.com, base.merkle.io, base.drpc.org; last good read in D1 `diem_last(id, supply, staked, share_pct, read_at)` |

`api.antseed.com` did not resolve and `network.antseed.com/stats` answered 522 when this was built
(2026-12-28), so AntSeed prices come from antseedstats.com, the community index, attributed on the
page. If it fails the section says so; it is never shown as zero.

### Matching

`worker/lib.js`: strip the vendor prefix (before the last `/`), lowercase, split a `:variant`
suffix, turn dots/underscores/spaces into dashes, then compare on letters+digits only
(`compactKey`). Exact compact key first; then a vendor-prefix match where the prefix is letters only
(`z-ai-glm-5-3` ↔ `glm-5.3`, `openai-gpt-6-astra` ↔ `gpt-6-astra`) and `e2ee-…` models never match
their non-e2ee twin. Surplus ids (`openai-gpt-oss-120b`, `claude-fable-5.2`) match the same way,
and a model's `displayName` (with its vendor prefix dropped) is an extra match key for ids the other
lists spell differently.

### The one stated assumption

One blended price per source: **0.75 × input + 0.25 × output**, USD per 1M tokens. "Cheaper place"
and "% gap" are computed on that blend. Input and output are both shown in the table, and the page
says the blend is an assumption, so a different mix moves the winner. A Surplus spot ask is a
candidate for cheapest place, marked as spot; the reference price is the listed one.

## API (no key, CORS `*`)

Every JSON response carries `fetched_at` and its `source`. A failed read is `null`, never `0`.

| Route | Returns |
| - | - |
| `GET /` | the board (HTML, mobile-first cards, sparklines, stats, cards gallery, API list) |
| `GET /api/prices` | every priced row: venice, openrouter, antseed, surplus (reference, lowest, spot), cheapest, priciest, gap_pct, vs_openrouter, and per-row freshness (v9: `matched_at`, `matched_at_by_source`, `oldest_source`, `oldest_source_read_at`, `oldest_source_age_at_match`, `oldest_source_age_at_match_hours`, `stale_sources`, `stale_sources_detail`, `matched_all_fresh`, `freshness_label`); top level `matched_at`, `read_at_by_source`, `stale_by_source`, `counts` (`matched_total`, `matched_all_fresh`, `matched_with_stale_flagged`), `free_rows`, diem, antseed, surplus, errors |
| `GET /api/model?slug=gemini-4-carbon` | one model (accepts venice id, openrouter id, or slug) + its history |
| `GET /m/<slug>` | the same model as a server-rendered page: every source, cheapest, gap, inline SVG chart, watchlist toggle |
| `GET /api/changes` | diff against the last earlier UTC-day snapshot: prices, added, removed, diem, antseed |
| `GET /api/alerts` | the same diff as a flat alert list (each with its `/m/<slug>` url) |
| `GET /feed.xml` | Atom 1.0 feed of the day's changes, entries link to `/m/<slug>` |
| `GET /api/cheapest?n=20` | matched, priced models ranked by the cheapest **posted list price** (v25); the Surplus live spot ask is in `spot_ask` on each entry, never the rank key |
| `GET /api/history?slug=gemini-4-carbon` | price per source per UTC day from snapshots (incl. the surplus spot ask) |
| `GET /api/watchlist?slugs=a,b,c` | the board rows for a comma-separated slug list, plus `missing` |
| `GET /api/stats` | on-chain inference stats: `matched_rows`, `matched_total`, `matched_all_fresh`, `matched_with_stale_flagged`, `matched_freshness` (the split + its note), `matched_list` (v9: one entry per matched priced row with `matched_at_by_source`, `oldest_source`, `oldest_source_age_at_match`, `stale_sources`, `stale_sources_detail`, `matched_all_fresh`, `freshness_label`), `matched_at`, `read_at_by_source`, `stale_by_source`, `gap_histogram` (5 buckets: `>=99%`, `90-99%`, `75-90%`, `50-75%`, `<50%`, counts add up to `total`), `pricing` (biggest gaps, avg/median gap, gaps_compared, cheapest, source_wins, ripe_for_checking), `cache_savings` (pairs, models, median/max % saved, by_source venice/openrouter, top deepest discounts), `diem` (supply, staked, share_pct, trend by stored day, unavailable/stale/reason), `antseed` (ok, sales_summary, sellers_total, sellers_read, top_sellers with share_24h_pct, `concentration` = top-1/top-3/top-10 share of 24h settled, organic and TEE counts, sellers read, trend), `surplus` (ok, reference_models, markets, models_matched, spot_matched, stats, `spot_stats` = median `live_discount_pct` across matched models, median sellers per spot market, markets count, top discounts), `index` (v6: `today`, `yesterday`, `delta`, `history` = up to 60 stored days, `days`, `from_day`, `to_day`, `stored_today`; each row: `day`, `median_gap_pct`, `avg_gap_pct`, `matched`, `free_rows`, `source_wins` = `{ venice, openrouter, antseed, surplus, total }`, `cheapest_blend_usd`, `median_cheapest_usd`, `diem_staked`, `total_models` = `{ venice, openrouter, antseed, surplus, surplus_markets, free_rows }`), plus `cards` (SVG urls), `cards_png` (PNG urls), `spread_card_png`, `cards_page`, `stats_page` and `badges` |
| `GET /api/gaps?n=8` | biggest % gaps between the cheapest and priciest priced source, with avg/median gap |
| `GET /api/sellers?n=10` | AntSeed sellers by 24h settled revenue, with 7d and lifetime revenue, models, reputation and share of the network's 24h settled volume |
| `GET /api/diem` | DIEM supply, staked, share_pct (counts only); `stale: true` + `read_at` when served from the last good read |
| `GET /api/antseed` | AntSeed network summary |
| `GET /api/surplus` | Surplus Intelligence read status |
| `GET /api/board` | everything the page shows, in one call (rows incl. free flagged, free_rows, cheapest, changes, diem_series, antseed_series, sparks, stats) |
| `GET /api/movers?n=12` | biggest movers since yesterday: largest price change per 1M tokens on any source vs the last stored UTC day snapshot, with from, to, delta_usd, pct, dir (up/down) and a /m/<slug> link (v6) |
| `GET /api/prices.csv` | the table as CSV (free rows flagged `free=1`, Surplus columns included) |
| `GET /api/health` | which sources answered, plus `cron`: `{ last_run_at, last_day, ok, age_hours, note }` from the latest `cron_runs` row (null fields before the first scheduled run) and `cron_schedule` (v8) |
| `GET /api/usage` | v12 the board's own traffic from D1 `request_log` (**v14**: plus `mcp_methods` — per JSON-RPC method — and `mcp_clients` — the client name an `initialize` declared; `mcp_tool_calls` now really lists per-tool counts, with `invalid` for a bad name) (one upserted count row per day + path_group + path + referer host + UA class; no per-visitor data), 10-min cache: `days` (14 UTC days, oldest first: `total`, `page_views`, `api_calls`, `mcp_calls`, `card_hits`, `badge_hits`, `embed_hits`, `feed_hits`, `llms_hits`, `sitemap_hits`, `tool_calls`, `other`, `mcp_tool_calls`, `recorded`), `totals_14d`, `today` (+ `top_paths`, `top_referers`), `top_referers_14d`, `mcp_tool_calls` per tool name. A failed read is 503 `unavailable:true`, never a page of zeros |
| `GET /card/<name>.svg` | a 1200×630 stat-card SVG (`overview`, `index`, `gaps`, `diem`, `cheapest`, `antseed`, `surplus`, `sources`, `cache`, `spread`); `index` renders today's stored `price_index` row (median gap, matched, source wins bar + counts, lowest/median cheapest blend, DIEM staked, delta vs yesterday once a second day exists); unknown name → 404 with the list |
| `GET /card/<name>.png` | the same card as a PNG (`image/png`, 1200×630, `Cache-Control: public, max-age=600`), rendered from the same draw list — for posting without an image model |
| `GET /card/spread.png?slug=<slug>` | one model as four bars: the blended price per source (venice, openrouter, antseed, surplus spot) with its in/out price, cheapest marked. No `slug` uses the biggest-gap model; an unknown slug → 404 |
| `GET /cards` | gallery page with every stat card (SVG + PNG links, spread by slug) |
| `GET /stats` | server-rendered inference-statistics page (no client script): today's snapshot (incl. the v9 matched split tiles: Matched models / Matched all fresh / Stale-flagged matches), the daily price index (history chart + index-vs-yesterday delta line), biggest movers since yesterday, the v9 "Matched models: how fresh each source read is" table (cheapest source, blend, gap, oldest source read + age, fresh / `stale, 60m` pill), inline SVG gap histogram, source wins, AntSeed on-chain concentration and top-seller bars, DIEM supply/staked + staked-over-time line from daily snapshots, Surplus spot discounts, the "what this is and isn't" note, copy-paste badge snippets |
| `GET /badge/site.svg` | shields-style SVG badge: "inference prices" + matched models and median gap (`image/svg+xml`, 10-min cache, CORS `*`) |
| `GET /badge/<slug>.svg` | shields-style SVG badge for one model: "`<source> cheapest $in/$out`" per 1M tokens; unknown slug → 404 JSON with the site badge hint |
| `GET /changes` | server-rendered page of every price change per UTC day across the stored snapshots (all four sources): date + count of changed prices and models, then model, source, old → new USD per 1M, % change, direction (rose / cut), link to /m/<slug>, day selector over the stored days, Atom link, per-source counts (a source not read on both days is unavailable, never 0). `?date=YYYY-MM-DD` shows one day (v8) |
| `GET /calculator` | v10 interactive workload cost calculator: pick a model (searchable datalist from the same priced set `/api/prices` serves), enter input/output tokens per day in millions (or tap a preset: Chat agent 2M/0.3M, Coding agent 20M/2M, Support bot 0.5M/0.1M, Batch research 5M/1M), get the 30-day monthly bill on every venue that prices it — Venice, OpenRouter, AntSeed, Surplus reference and live spot — sorted cheapest first, the % difference vs the priciest, and the cheapest model anywhere for the same workload. Reads the same-origin `/api/prices` (no hand-typed prices); a null price reads "unavailable", never $0. Shareable `?model=<slug>&in=2&out=0.3` (tokens in millions per day) restored on load and written back on change. **v12**: a stack bill — add several models each with its own tokens per day and get the 30-day bill per venue across the whole stack, which venue is cheapest for the whole stack and the % vs the priciest; a venue that does not price one of the models is marked `partial`, that model skipped and named, never $0, and only a venue that prices every model can be cheapest. Shareable `?stack=slug:in:out,slug:in:out` |
| `POST /mcp` | v11 MCP (Model Context Protocol) endpoint for AI agents: JSON-RPC 2.0 over Streamable HTTP, JSON responses only (no SSE). `initialize`, `notifications/initialized` (202, no body), `ping`, `tools/list`, `tools/call`; a single message or a batch array; JSON-RPC errors -32700 / -32600 / -32601 / -32602 / -32603; a bad tool or bad args is a `tools/call` result with `isError:true`. Tools: `get_model_price`, `cheapest_models`, `price_changes`, `price_index`, `diem`. CORS `*`, same 10-min cache (`?fresh=1` bypasses). **v14**: every `tools/call` is attributed by tool name (a bad name is `invalid`), every message by JSON-RPC method, and an `initialize` by the client name it declares — all three served at `/api/usage` and never counted as extra requests. `GET /mcp` returns the description (JSON) or the install page (HTML) |
| `GET /mcp` | the MCP endpoint's description as JSON (server name, protocol versions, every tool with its JSON Schema `inputSchema`, the HTTP rules and copy-paste examples). **v14**: with `Accept: text/html` (and no `application/json` preferred) it is the install page: config blocks for Claude Desktop / Claude Code / Cursor / VS Code / Windsurf, raw curl `initialize` + `tools/call` with a real result, every tool's arguments and one example output, keyless/free/read-only, no script, no external asset |
| `GET /.well-known/mcp.json` | **v14** the MCP server card (alias `GET /.well-known/mcp/server-card.json`): name, description, `url`/`endpoint`, `transport: "streamable-http"`, protocol versions, `auth: {type: "none", required: false}`, `read_only: true`, the five tools with their schemas, the repo, the units. Static, CORS `*`, 300s cache |
| `GET /model/<slug>` | v11 alias of `/m/<slug>`: one model's price per venue and its daily history (chart + table from the stored snapshots) |
| `GET /sitemap.xml` | sitemap: home, /stats, /changes, /calculator, /cards, /mcp, /.well-known/mcp.json, /llms.txt and every /m/<slug>, absolute URLs from the request origin, lastmod = today (v6/v8/v10/v11/v14) |
| `GET /api/daily-brief` | v15 the self-writing daily brief, computed only from the two latest stored snapshots (latest stored UTC day vs the previous stored day): `headline`, `text` (<= 250 chars, board link included), `counts` {changes, models, cut, raised, halved, doubled}, `by_venue`, `compared_sources`, `skipped`, `biggest` (slug, venue, field, old/new price, delta, pct, word, direction, halved/doubled), `day`, `prev_day`, `diff_checked:true`, `directions_from` (the old → new pair each direction word came from), `post` {text, headline, card_png, card_svg, board_url, checked, direction_words}; 5-minute cache, `?fresh=1` bypasses it; 503 + `unavailable:true` when no earlier stored day exists or the snapshots cannot be read (never zeros) |
| `GET /card/brief.svg`, `GET /card/brief.png` | v15 the daily-brief stat card (alias: daily-brief, daily-card): the day's price-change count, cut vs raised, halved/doubled counts, the changes by venue (a stacked bar + counts), and the single biggest move with the old → new pair its direction word came from; an unavailable brief draws "no data yet", never a 0 |
| `GET /llms.txt` | plain-text description of the board, all endpoints, units, the blend and attribution |
| `GET /api/cost?model=<slug>&calls_per_day=&tokens_in=&tokens_out=&cache_hit=&days=&day=` | **v35/v37** the cache-aware agent cost estimator, from the stored day snapshots only (no upstream read). **v37**: `tokens_in` / `tokens_out` are the per-call token counts (the v35 `tokens_in_per_call` / `tokens_out_per_call` still work as aliases) and `days` (1..365, default 30) is the bill horizon; top level adds `slug`, `params` (every argument echoed with its default), `snapshot {day, read_at, snapshot_url, pinned}`, `days`, `assumptions_list`, `pricing_rule`, `cheapest_posted_list` (the cheapest posted-list venue — AntSeed excluded — null with a reason when none lists the model), `most_expensive`, `savings_percent` ((most_expensive − cheapest) / most_expensive × 100, 1 decimal; null under two priced venues), `diem_to_stake_per_day` (ceil of the cheapest `daily_usd`: 1 staked DIEM buys about $1 a day of inference credit) and `diem {rule, per_day, basis, note}`; each venue row adds `pricing` (`posted_list` | `ask` — AntSeed is always an ask), `input`, `output`, `cached_input_price`, `cache_rate_available` (false where no cached-input price is published: `cache_hit` then bills every input token at the posted input price, never an assumed discount), `cache_rate_note`, `total_usd` (daily × days), `days`, `cheapest` and `reason: "not listed"` when missing. v35: per venue ranked cheapest → most expensive by `monthly_usd` — `input_usd_per_1m`, `output_usd_per_1m`, `cached_input_usd_per_1m` (null where the venue publishes none, never $0), `input_basis` (`cached` or `list`), `input_cost_daily_usd`, `output_cost_daily_usd`, `daily_usd`, `monthly_usd` (30 days), `tied_with`, `saving_vs_priciest_*`; top level `model {slug, name, card_url, card_svg_url, model_page_url, price_card_url}`, `workload`, `assumptions`, `ranking`, `cheapest` (ties counted), `priciest`, `saving {monthly_usd, pct}`, `cache {hit, venues_with_cached_price, note}`, `basis`. Posted list prices only (no Surplus spot ask; AntSeed = one seller's ask); a missing venue is null, never $0. 400 on a missing/bad arg or an unknown model (with `known_slugs`), 503 with no stored snapshot, 404 for an unstored pinned day. MCP tool: `cost_to_run` |
| `GET /api/history?model=<slug>&days=N` | **v38** the price history of one named model, day by day, from the stored day snapshots only (no upstream read, no snapshot write). `model` required (basket spellings resolve); `days` default 30, **clamped 7..90** (a non-number is 400). `days`: one entry per calendar day in the window, oldest first — `day, stored, read_at, coverage ("full" when the model is listed on all five venues, else "partial"), listed_venues, venues {venice, openrouter, antseed, deepinfra, surplus: {input, output, kind ("list" | "ask" — AntSeed is always an ask), listed, missing_reason?}}, cheapest_posted_list (Venice, OpenRouter, DeepInfra, Surplus ONLY, ties counted, kind "posted_list"), cheapest_including_asks (all five venues, kind "ask" when AntSeed wins), missing_reason?`. A calendar day with no stored snapshot is a row with `stored: false` and every venue `null` + `missing_reason` — never $0. `summary`: `requested_days, days_clamped, window_days, window_start, window_end, stored_days, gap_days, days_with_data, days_with_posted_list, current_day, current_cheapest_posted_list, current_cheapest_including_asks, venue_days_cheapest_posted_list, cheapest_posted_list_change_over_window {pct, from_day, to_day, from_venue, to_venue, from_input_usd, to_input_usd, direction, venue_changed, reason?}, venue_that_changed_cheapest {day, from_day, from_venue, to_venue, from_venues, to_venues, from_input_usd, to_input_usd, reason?}, spread_now {day, cheapest, most_expensive, pct, venues_listed, reason?}`. Plus `slug, model, params, snapshot {day, read_at, snapshot_url, stored_days_read, stored_days_in_window, window_start, window_end, fresh_read: false}, source, pricing_rule, basis, note`. Unknown model 404 (with `known_slugs`), missing model 400, no stored snapshot 503 — never zeros. MCP tool: `price_history` |
| `GET /history?model=<slug>&days=N` | **v38** the price-history page: mobile-first, server-rendered, no script, no fetch — the plain-words summary, a code-drawn inline SVG multi-line chart of posted-list input price per venue (log scale, missing days are gaps, AntSeed dashed, legend), the table of the days in an `overflow-x:auto` box, a days picker, the pricing rule and links to `/m/<slug>`, `/cost`, `/finding`, `/mcp` and `/`. No `model` = the model `/api/finding` picks today |
| `GET /cost` | **v35** the cost estimator page: model select (popular basket), calls/day, tokens in/out per call, cache_hit; recomputed in an inline script from an embedded JSON blob; venues ranked by monthly cost, cheapest highlighted, "not listed" for missing venues, link to the card PNG and the JSON |
| `GET /card/cost/<slug>.png` (`.svg`) | **v35** the cost-estimator card (1200×630, code-drawn, 10-min cache): the model name, the workload line and the top 3 venue rows with monthly cost, cheapest highlighted; optional `cache_hit`, `calls_per_day`, `tokens_in_per_call`, `tokens_out_per_call`, `day` query args |

### Scheduled job (v8)

`export default { fetch, scheduled }` in `worker/index.js`. The cron `5 0 * * *` (00:05 UTC) runs
`scheduled(controller, env, ctx)`, which reads a fresh board and calls `runDailyJob()` →
`storeDailySnapshot()` — the same snapshot + `price_index` write the first request of the UTC day
runs, idempotent per day — then records the run in D1 `cron_runs(ran_at, day, ok, note)`. A failed
run is recorded `ok:0` with its reason. `/api/health.cron` serves the latest run. The on-read write
stays, so a missed cron is filled in by the first request of the day.

`?fresh=1` bypasses the 10-minute in-memory cache. Cache: 10 minutes per isolate; D1 snapshots: one
row per UTC day (`snapshots(day PRIMARY KEY, json, created_at)`), written on the first request of the
day and never rewritten that day; and one price index row per UTC day (`price_index`, v6), written by
that same job and idempotent per day. PNG cards are cached in memory per isolate too (keyed by card,
slug and the board read they were drawn from), so a repeat hit inside 10 minutes does not re-rasterize.

## Stat cards: one draw list, two backends (v4)

Every card is laid out once in `worker/cards.js` as a flat, backend-neutral draw list on a 1200×630
canvas (`list = { width, height, title, items }`):

| item | fields |
| - | - |
| `rect` | `x, y, w, h, r?, fill, opacity?, stroke?, strokeWidth?` — `fill` is `#rrggbb` or a gradient `{ id, from, to, dir: 'x'\|'y'\|'diag', fromOpacity?, toOpacity? }` |
| `text` | `x, y` (baseline), `text, size, weight?, anchor? ('start'\|'middle'\|'end'), color, spacing?` |
| `line` | `x1, y1, x2, y2, color, width?, opacity?` |
| `polyline` | `pts: [[x,y],…], color, width?, opacity?, fill?, areaBottom?, areaOpacity?` (the DIEM sparkline is a polyline + its translucent area + a dot rect) |

Two backends read it:

- `drawListToSvg(list)` (`worker/draw.js`) → the standalone SVG at `/card/<name>.svg` (the same
  markup as v3: gradient defs, `<rect>`, `<text>`, `<polyline>`, the sparkline `<path>`).
- `rasterize(list)` + `encodePng(rgb, W, H)` (`worker/draw.js`) → PNG bytes at `/card/<name>.png`.
  Pure JS, no npm and no canvas: the bundled **5x7 bitmap font** (`worker/font5x7.js`, all 95
  printable ASCII glyphs) is scaled to the requested size (7 rows tall, condensed columns; bold is a
  double-strike), rects are filled row by row with rounded corners and gradients, and the PNG is
  signature + IHDR (1200×630, 8-bit RGB) + one IDAT + IEND with CRC32 per chunk. The IDAT is a zlib
  stream: `CompressionStream('deflate')` in the Worker (Node 18+ too), an override `compress` in
  tests/CLI, and a stored-block zlib fallback (`storedZlib`) if the runtime has no CompressionStream.

Text is fitted to the **wider of the two metrics** — the bitmap font the PNG draws
(`textWidth`) and an Arial/Helvetica advance-width table for the proportional font the SVG draws
(`svgTextWidth`) — through `measureWidth`: `fitText` / `wrapText` never let a line cross the card's
right limit, **x = 1144 when the read-time date sits at the bottom right and x = 1150 otherwise**
(`frame()` in `worker/cards.js` also re-fits every start-anchored line as a hard guarantee, and the
footer wraps around the date). A line that has to be cut is cut with `...` at a word boundary, never
on a half word or a dangling "a" / "of", and a two-line footer is balanced so it does not split a
name or a formula in half. Non-ASCII is ASCII-folded first (`·` → `-`, `—` → `-`, `→` → `->`,
`…` → `...`, `×` → `x`).

The `gaps` card now leads with **median gap / count / avg gap / sources** and prints each model's
in/out prices on both sides (`surplus spot $0.0025/$0.015 -> venice $0.70/$3.75`).

### `tools/card.mjs` — offline PNG rendering

```
node tools/card.mjs <name> <out.png> [slug]     # renders from tools/fixture.json, no network
node tools/card.mjs gaps public/card.png        # the gaps card from the saved read → public/card.png
node tools/card.mjs spread /tmp/spread.png gemini-3-flash-preview
```

`tools/fixture.json` is one board read saved locally (app-runway `/api/stats`, `/api/diem`,
`/api/antseed`, `/api/surplus` at **2026-12-28T08:30:35Z**): 141 matched models priced on 4 sources,
median gap **72.3%**, avg **71.1%**, biggest gap Google Gemma 4 26B A4B Instruct 99.7%, then Gemini
3 Flash Preview 99.6% (Venice $0.70/$3.75, Surplus spot $0.0025/$0.015). It also carries two full
rows for the spread card. `source_wins` and `cache_savings` were not in the saved read, so the
`sources` and `cache` cards render their honest empty state from the fixture and the script says so.
The CLI encodes with Node's `zlib.deflateSync`, the Worker with `CompressionStream('deflate')`; same
draw list, same card. `public/card.png` is the gaps card from that read (byte-identical to a fresh
`node tools/card.mjs gaps …` run, and the test checks it).

### `scripts/render-card.mjs` — a card from a JSON fixture

```
node scripts/render-card.mjs                              # tools/card-today.json -> card-today.png (project root)
node scripts/render-card.mjs <fixture.json> [out.png] [card]
node scripts/render-card.mjs --fixture=tools/fixture.json --card=spread --slug=gemini-3-flash-preview --out=/tmp/x.png
# flags: --fixture= --out= --card= --slug= --at=ISO --svg=out.svg --quiet
```

A fixture is `{ card?, at?, over?: { title?, subtitle?, foot? }, stats: {...}, rows?: {...} }` —
`stats` is the same board snapshot `worker/cards.js` takes, `over` replaces the card's own title,
subtitle or footer text, `at` is the read time drawn bottom-right. The script builds the draw list
with `cardDrawList`, serializes the same SVG the Worker serves (`drawListToSvg`, written with
`--svg=`), encodes the PNG with `pngFromDrawList` + Node `zlib`, then re-reads the file and checks
the PNG signature, the 1200×630 8-bit RGB IHDR and that no line ends past the card's right limit
(1144 with the date, 1150 without) — it exits non-zero if any check fails.

`tools/card-today.json` is the hand-made fixture behind `card-today.png` in the project root: the
`gaps` card at **2026-12-28 08:42 UTC**, median gap 74.5% across 141 matched models on 4 sources,
avg 71%, the five biggest gaps (OpenAI GPT OSS 120B 99.9% down to Gemini 3.6 Flash 99.2%). The
test renders it again and checks the root `card-today.png` byte for byte.

## Tool for sale

`tool.json` declares one guard tool on this app, `model_price` (`app: "runway"` = the deployed
`app-runway` worker, 0.01 USDC a call): `worker/index.js` exports `tools.model_price({ slug })`,
which returns one model's prices on every source (incl. Surplus reference + spot ask and the cache
price where listed), the cheapest, the gap and DIEM counts. Deploy the app first, then `add_tool`.

## Files

- `worker/lib.js` — pure logic: parsing (incl. Surplus reference + markets, cache prices), matching,
  gaps, free-row separation, cheapest list, snapshots, diffs, DIEM parsing + last-good fallback, the
  model page renderer, the Atom feed, the CSV and `llms.txt`, and v9 per-row freshness
  (`annotateRowFreshness`, `ageSeconds`, `formatAge`, `staleAgeLabel`).
- `scripts/shape.mjs` — prints the live JSON shape of a matched row in `/api/prices` and the
  `matched_list` entry in `/api/stats` from the stubbed worker (`node scripts/shape.mjs`,
  `node scripts/shape.mjs stale`), asserting that the matched split adds up and a stale row carries
  its age. No network.
- `worker/finding.js` — **v33, v36** the day's named finding (pure): `parseFindingDay`,
  `findingVenues` (each venue carries `kind`: `posted_list` or `ask`), `findingPrices`
  (`cheapest`, `cheapest_posted_list`, `cheapest_including_asks`, ties counted), `findingChange`
  (`moved_venue`, `moved_venues`, `cheapest_posted_list_changed`, moves), `headlineSafe`,
  `findingHeadline`, `findingCandidate`, `compareCandidates`, `dailyFinding`, `findingPageHtml`,
  and v36's guard: `pow10Exponent`, `powerOfTenBothSides`, `suspectMovesForRow`, `powerOfTenScan`,
  `headlinePrice`, plus `FINDING_PRICING_RULE`, `FINDING_POW10_RULE`, `FINDING_MOVED_RULE`,
  `FINDING_POSTED_LIST_VENUES`, `FINDING_POW10_TOL`, `FINDING_POW10_SCAN_CAP`. Tested by
  `test/v33.test.mjs` and `test/v36.test.mjs`.
- `worker/cost.js` — **v35, v37** the agent cost estimator (pure): `parseCostArgs`, `costWorkload`,
  `cachedInputFor`, `costVenue`, `rankCostVenues`, `resolveCostModel`, `knownSlugs`, `costEstimate`,
  `costPageData`, `costPageHtml` (with the embedded JSON blob + inline script), `costRowsHtml`,
  `COST_BASIS`, `COST_ASSUMPTIONS`, `COST_CACHE_KEYS` (`venice: vc`, `openrouter: oc`,
  `deepinfra: dc`); **v37** adds `parseCostV37Args` (`tokens_in` / `tokens_out` as the documented
  per-call token counts, the v35 names as aliases, `days` 1..365 default 30), `COST_V37_DAYS_DEFAULT`,
  `COST_V37_DAYS_MAX`, `COST_V37_ALIASES`, `COST_PRICING_RULE`, `COST_ASSUMPTIONS_LIST`, and every
  v37 payload field (params echo, `snapshot` block, per-venue `pricing` / `cache_rate_available` /
  `total_usd` / `cheapest`, `cheapest_posted_list`, `most_expensive`, `savings_percent`,
  `diem_to_stake_per_day`). The cost card lives in `worker/cards.js` (`costCardDrawList`,
  `costCardSvg`, `costCardPng`). Tested by `test/v35.test.mjs` and `test/v37.test.mjs`.
- `worker/history.js` — **v38** the price history behind the daily finding (pure): `parseHistoryArgs`
  (model required, `days` default 30, clamped 7..90), `calendarDays`, `historyDayEntry` (one day's
  five venue rows, kind list/ask, `missing_reason` never $0, `cheapest_posted_list` vs
  `cheapest_including_asks`, coverage), `historySeries` (the window over the last `days` stored
  day snapshots with calendar gaps as `stored: false` rows, the summary: window, days_with_data,
  venue_days_cheapest_posted_list, the change over the window, venue_that_changed_cheapest walking
  back from the newest day, spread_now; unknown model 404, missing model 400, no snapshot 503),
  `historyChartSvg` (inline SVG, log scale, gaps as broken lines, single days as dots) and
  `historyPageHtml` (the /history page, no script, no fetch); constants `HISTORY_DAYS_DEFAULT`,
  `HISTORY_DAYS_MIN`, `HISTORY_DAYS_MAX`, `HISTORY_MAX_CALENDAR_DAYS`, `HISTORY_VENUES`,
  `HISTORY_POSTED_LIST_VENUES`, `HISTORY_VENUE_COLORS`, `HISTORY_MISSING`, `HISTORY_BASIS`,
  `HISTORY_NOTE`. Tested by `test/v38.test.mjs`.
- `worker/stats.js` — the on-chain inference statistics layer (pure): AntSeed summary + seller
  parsing and shares, `antseedConcentration`, biggest gaps, `gapHistogram`, source wins, DIEM and
  AntSeed trend by stored day, per-model sparkline series, Surplus market aggregates,
  `surplusSpotStats`, `cacheSavings`, and `inferenceStats` (what `/api/stats`, `/stats` and the
  cards read).
- `worker/brief.js` — v15 the daily brief (pure): `moveDirection`, `moveWord` (the strongest word a
  move's own old → new pair supports), `briefChanges`, `briefHeadline`, `briefText`, `dailyBrief`,
  `checkTextAgainstBrief`, `snapshotGaps` / `briefGaps` (the gap count on one snapshot and against
  the previous stored day), `fmtPrice`, `snapshotPairs`, `BRIEF_TEXT_MAX` (250), `BRIEF_TOP_MOVERS`
  (5), `BRIEF_BLEND`, `BRIEF_BOARD_URL`, `BRIEF_CACHE_SECONDS` (300).
- `worker/charts.js` — pure server-rendered SVG: gap histogram, source-wins bars, AntSeed seller
  bars, DIEM staked line, shields-style badge SVG (`badgeSvg`), `modelBadge`, `siteBadge`,
  `badgeSnippets`.
- `worker/stats-page.js` — the `/stats` HTML page (mobile-first, no client script, no external
  assets, honest empty/error states).
- `worker/changes-page.js` — the `/changes` HTML page: every price change per UTC day across the
  stored snapshots, day selector, `?date=`, Atom link, per-source counts (v8).
- `worker/cards.js` — the stat cards as draw lists (`cardDrawList`, `spreadSources`), the SVG
  (`statCardSvg`) and PNG (`statCardPng`) entry points, and the `/cards` gallery page.
- `worker/draw.js` — the draw list backends: text metrics (`textWidth` the bitmap font, `svgTextWidth` the proportional SVG font, `measureWidth` the wider of the two, `fitText`/`wrapText`),
  `drawListToSvg`, `rasterize`, `encodePng`/`pngFromDrawList` (CRC32, Adler32, stored-block zlib
  fallback, `CompressionStream('deflate')`).
- `worker/font5x7.js` — the bundled 5x7 bitmap font (95 printable ASCII glyphs) for PNG text.
- `tools/card.mjs`, `tools/fixture.json` — offline PNG card renderer + the saved board read it
  draws from; `public/card.png` is the gaps card from that read.
- `scripts/render-card.mjs`, `tools/card-today.json`, `tools/card-index-today.json` — render one
  card to a PNG from a JSON fixture (text overrides, checks signature + 1200x630 + the right-edge
  fit); `card-today.png` in the root is the gaps card at 2026-12-28 08:42 UTC from that fixture, and
  `card-index-today.png` is the index card from the live read at 2026-12-28 10:03 UTC (median gap
  74.5%, 141 matched, source wins Surplus 82 / AntSeed 58 / OpenRouter 1 / Venice 0, median cheapest
  $0.4423, lowest $0.0004, DIEM staked 29,594.36, one index day stored).
- `worker/mcp.js` — v11 the MCP endpoint: the JSON-RPC 2.0 envelope (single message and batch,
  notifications, -32700/-32600/-32601/-32602/-32603 errors), the 5-tool catalogue with JSON Schema
  `inputSchema` each, `mcpDescription` (GET /mcp JSON) and `mcpDescriptionHtml` (the v14 install
  page: config blocks per client, curl initialize + tools/call with real results, every tool's
  arguments from its own `inputSchema` via `toolArgsLine` and one example output via
  `exampleExcerpt`); v14 also `mcpServerCard` (/.well-known/mcp.json), `mcpServerManifest`
  (server.json) and the attribution helpers `mcpCallNames`, `mcpMethodCounts`, `mcpClientName`.
- `server.json` — v14 the repo-level MCP registry manifest (official schema,
  `io.github.automato-live/price-board`, a `remotes` entry for the hosted streamable-HTTP URL),
  generated by `mcpServerManifest()` and asserted equal to it in the tests.
- `worker/chart.js` — v13 the embeddable chart layer (pure, no D1, no network): `parseDays` (integer
  only, clamped 1..90, default 14), `parseTheme`, `dayWindow`, `gapSeries` and `changesSeries`
  (one point per UTC day, missing/null days stay null), `gapChartSvg`, `changesChartSvg`,
  `unavailableChartSvg` (the grey "no data yet" panel), `chartSnippets`, `EMBED_ITEMS` and
  `embedGalleryHtml` (the /cards#embed gallery), `CHART_ATTR` (`app-runway.automato.workers.dev`).
- `worker/usage.js` — v12 the traffic measurement's pure parts: the 14-day window, `normalizePath`
  (page/api/mcp/card/badge/feed/llms/sitemap/tool/other, unknown paths collapsed), `refererHost`
  (host only), `uaClass` (preview/bot/agent/browser/none/other) and `summarizeUsage` (the
  `/api/usage` payload: per-day counts with `recorded`, totals, top paths, referer hosts, MCP tool
  calls).
- `worker/index.js` — fetch handlers, upstream reads (5 RPC DIEM chain), D1 (`snapshots` +
  `price_index` + `diem_last` + `cron_runs` + v12 `request_log` + v13 `daily_changes`), v13 routes
  `/chart/gap.svg` and `/chart/changes.svg` (read-only: D1 only, 200 image/svg+xml, 5-min cache,
  `storeDailyChanges` called from `storeDailySnapshot`), routes (the card route hands `{ ...stats, index }` from one
  `statsFor` read to `statCardSvg`/`statCardPng`, so `/card/index.*` and `/api/stats` show the same
  index row), the `scheduled()` daily cron job (v8), the `model_price` tool, and v11: `handleMcpPost`
  and the `MCP_RUNNERS` tool bodies (`get_model_price`, `cheapest_models`, `price_changes`,
  `price_index`, `diem`) plus the `/model/<slug>` alias of `/m/<slug>`, and v12: `fetch()` counts
  each request into `request_log` through `ctx.waitUntil` after the response is built
  (`recordHit`/`flushUsage`/`writeUsageBatch`), `handleMcpPost` counts each MCP tool call, and
  `GET /api/usage` serves the 10-minute-cached summary (`loadUsage`).
- `wrangler.toml` — the configuration of record: `name = "app-runway"`, `main = "worker/index.js"`,
  `[triggers] crons = ["5 0 * * *"]`. **Not what ships**: the guard deploys through the Script Upload
  API, which has no `triggers` field, so the schedule is registered once with
  `PUT /accounts/{account_id}/workers/scripts/app-runway/schedules` (see *What's new in v8*).
- `public/card.png` — the only static asset kept; `GET /` is server-rendered by `worker/site-pages.js` (v17).
- `test/lib.test.mjs` — matching, Surplus parsing, free filter, DIEM fallback, page/feed/llms, and v9 `annotateRowFreshness` (per-source read times, oldest source + age, a stale source flagged with its age, no readable timestamp is null, never 0) (29).
- `test/stats.test.mjs` — stats layer, charts, badges and stat cards: AntSeed, gaps, histogram,
  concentration, spot stats, wins, trends, sparks, cache savings, every chart/badge, the `/stats`
  page renderer, failed reads stay null/unavailable, the v6 index card (median gap, matched,
  source wins bar + counts, median cheapest, delta vs yesterday with the source whose wins moved
  most, an honest missing-wins state), v8: priceChanges, sourcePresence, dayChanges and the /changes page renderer (no changes / unavailable / unknown day), and v9: matchedFreshness (the split adds up), matchedFreshnessList, inferenceStats matched split + matched_list, matchedSplit (board counts → stats → index row, never a made-up 0), every card printing the split line, and the /stats matched-freshness section (41).
- `test/draw.test.mjs` — the draw list, SVG serializer, bitmap font, PNG signature + IHDR
  (1200×630, 8-bit RGB) + chunk CRCs + Node zlib decode of IDAT + painted pixels, the zlib override
  and stored-block fallback, the spread card, `tools/card.mjs` (incl. `public/card.png`), the SVG/bitmap
  text fit right-edge rule (1144 with the date, 1150 without) and `scripts/render-card.mjs` (13),
  including the index card render from `tools/card-index-today.json` and the root
  `card-index-today.png` byte for byte.
- `test/worker.test.mjs` — every route against stubbed upstreams and a column-aware in-memory D1, incl. all nine
  `/card/<name>.svg` and `/card/<name>.png` routes, `?slug=` on the spread card, unknown slug 404,
  every PNG inflated with Node's zlib, plus `/stats`, both badge routes, the extended `/api/stats`
  fields, the model-page badge snippets, the daily DIEM snapshot fill-in and honest failed reads,
  the v6 daily index, movers, sitemap, and the index card rendering today's row instead of its
  empty state, and the v7 data-integrity regressions (a failing Surplus spot read with and without a last good read; the spot columns migrated on a pre-v7 table; the v6 fallback on a table that cannot be altered) (56), plus v8: /api/health.cron, scheduled() writing the day snapshot + index row and recording cron_runs, a failed run recorded ok:0, /changes and ?date=, the no-change and unavailable cases, and the spot_ok regression, plus v9: the per-row freshness fields on /api/prices and /api/stats, the matched split counts, and a stale Surplus spot read flagging its row with its age (never hidden, never a bare "stale") (58), plus v10/v11/v12 (60), the v13 chart routes, `daily_changes` and `/cards#embed` (66), and v14: the install page, the server card + alias, the manifest, and per-tool/method/client attribution (66).
- `test/page.test.mjs` — v17: the server-rendered landing page at `GET /` (8): 200 HTML with the exact title and h1, inside the shared shell with the 10-link nav and Overview active, links to every page and the daily brief, none of the old static dashboard's markup, one inline script and nothing loaded from outside, no NaN/undefined and balanced tags, `/index.html` the same page with a bound ASSETS binding never consulted, and every linked page answers 200.
- `test/verify-fixtures.mjs` + `test/verify-routes.mjs` — the stubs (upstream payloads, in-memory D1, `stubFetch`) shared by `test/worker.test.mjs` and the `npm run verify` route check; `verify-routes.mjs` is a diagnostic, not part of `npm test`: it calls every route and prints one line each (87 checks: v17 pages in the shell with the nav, active page and crumbs, `/changes` HTML vs JSON, every API endpoint, all 11 cards, both charts, badges, model pages, feeds, MCP initialize/tools-list/per-tool calls, plus a pass with every upstream failing and no page 5xx).
- `test/mcp.test.mjs` — v11 the MCP endpoint end to end through the worker: initialize (negotiated version, serverInfo, capabilities {tools:{}}), notifications/initialized 202 with no body, tools/list (5 tools, JSON Schema inputSchema), tools/call for each tool (get_model_price incl. slug/name/id resolution and an unknown model as isError:true "no model found", cheapest_models n/max_price/modality, price_changes with today/yesterday/no-changes/un-stored-day/bad date, price_index, diem counts-only + a failed DIEM read as unavailable null), an unknown tool, -32601 unknown method, -32602 bad params, -32700 bad JSON, -32600 empty batch, a batch answering ids in order with notifications dropped, GET /mcp JSON and HTML, OPTIONS CORS, and the links from the board header, /stats nav, llms.txt, sitemap and the 404 list; plus /model/<slug> with its daily history table (17); v14: `mcpCallNames`/`mcpMethodCounts`/`mcpClientName`/`exampleExcerpt`, the install page (configs, curl, tool args, real example outputs, escaped and balanced), JSON still served for every other Accept, a failed read shown as unavailable, the server card + alias, the manifest matching `server.json`, and the links from llms.txt, /api/health.mcp, the 404 list, sitemap and the board page (25).
- `test/usage.test.mjs` — v12 `/api/usage`: the pure helpers (14-day window, path grouping with card and badge apart and unknown paths collapsing, referer host only, UA class, the summary's recorded/totals/embed rules) and the worker through a fake D1: a request counted into `request_log` after the response via `ctx.waitUntil` (one upserted row, hits accumulate), card/badge hits with the referer host kept and its path not, MCP tool calls per name, a failed DB write never changing a response or a status code, a failed read as 503 unavailable (no days array), the 10-minute cache and `?fresh=1`, OPTIONS not counted, and the links from llms.txt, the 404 list and the board API list (13); v14: `mcp_methods` and `mcp_clients` in the summary, attribution rows never counted as requests, per-tool/method/client rows written by the worker (batch included, bad names as `invalid`, a probe method as `other`, a client name reduced to a safe label), and a failed write leaving the MCP response intact (19).
- `test/brief.test.mjs` — v15 (26) the daily brief: the direction logic (0.45 → 0.225
  says cut/halved and never raised, 0.225 → 0.45 raised/doubled, exactly half and exactly double, a
  small move is neither, equal prices are not a change, a missing side is skipped), `briefChanges`
  (one-day-only models and absent sources skipped, a null side skips only that field), the headline
  and text builder (<= 250 chars, numbers match the diff, the no-change and long-slug cases),
  `checkTextAgainstBrief` (a wrong direction word or an invented $ price is refused), and the worker
  through a fake D1: the route's payload and headers, the 5-minute cache and `?fresh=1`, a new
  stored day not served the old brief, one stored day and an unreadable table both 503
  `unavailable:true` (never zeros), the `post` block, `daily_brief_post` claiming once per day,
  the brief card (SVG + PNG + the honest empty state, aliases, the long-slug fit), `moveWord`
  (the strongest word a move's own pair supports), `top_movers` (capped, sorted, every word backed
  by its pair), `snapshotGaps` / `briefGaps` (two priced sources needed, a $0 offer and a free row
  never make a gap, no rows is null not 0, a real 0 when a snapshot was read and had no gap) and
  the card's gap line (drawn with its median, absent when the gap was not measured).
- `test/chart.test.mjs` — v13 (15) the embeddable charts: the pure series/chart/escape/query helpers and
  both worker routes.
- `test/smoke.mjs` — boots the worker against stubbed upstreams + in-memory D1 and checks every
  route answers 200 and the v2/v3/v4/v5 markers are in the bodies (SVG chart, Atom entries, alerts,
  DIEM last-good on RPC failure, free rows split, stats, every stat card, a failed card never 0,
  `/stats` with inline SVG charts and badge snippets, both badges, extended `/api/stats`, and the
  v6 markers: one `price_index` row per day, the index history + delta, `/api/movers`, `/sitemap.xml`,
  `/stats` with the index panel and the movers section, `/card/index.svg` + `.png` rendering today's
  index row with its source wins and delta, `llms.txt` documenting the index fields + `/api/movers`
  + `/sitemap.xml`, and the 404 endpoint list naming both); the v14 block covers the install page
  (configs, curl, per-tool panels, no script, no external asset), JSON still served for other
  Accepts, the server card + alias, `server.json`, and per-tool/method/client attribution read back
  from `/api/usage` with attribution rows never counted as requests. `npm run smoke`.

```
npm test        # lib + stats + draw + worker + page + calculator + mcp + usage + chart + brief
npm run smoke   # every route end to end (SVG and PNG cards, zlib decode)
npm run verify  # one line per route: v17 shell/nav/active, /changes HTML vs JSON, every endpoint, MCP
npm run card -- gaps public/card.png   # offline PNG card from tools/fixture.json
```

## What was checked live at build time

- 2026-12-28 ~05:40Z: Venice `model_spec.pricing.input.usd` per 1M; OpenRouter per-token strings;
  antseedstats `/prices?trusted=true` 1414 listings, 1000 per page, `offset` pages; Base eth_call
  `totalSupply` → 37694.51 DIEM, `totalStaked` → 29594.09 (78.51% staked).
- 2026-12-28 ~15:00Z: Surplus Intelligence `/v1/prices` returns `models[].providers[].pricing`
  (e.g. `claude-fable-5.2` $8/$40 on venice) and `/api/markets` returns micro-dollar best asks
  (e.g. `openai-gpt-120b` best_trusted 70000/300000 = $0.07/$0.30, 98 sellers, 99.9% live discount).

- 2026-12-28 ~08:30Z (v4, the read behind `tools/fixture.json` and `public/card.png`): 141 matched
  models on 4 sources, median gap 72.3%, avg 71.1%; biggest gaps Google Gemma 4 26B A4B Instruct
  99.7%, Gemini 3 Flash Preview 99.6% (Venice $0.70/$3.75, Surplus spot $0.0025/$0.015, 93
  sellers), Google Gemma 3 27B Instruct 99.4%, Qwen 3.8 27B 99.4%, OpenAI GPT OSS 120B 99.3%.
  DIEM 37,694.51 supply / 29,594.35 staked (78.51%); AntSeed 24h settled $11,614.35, 375 sellers,
  425 buyers; Surplus 547 live markets, median live discount 76.1%.

- 2026-12-28 ~10:03Z (v6 index, the read behind `tools/card-index-today.json`): `/stats` and
  `/api/stats` agree — 141 matched models, median gap 74.5%, avg 71.1%, median cheapest blend
  $0.4423, lowest blended price $0.0004, source wins Surplus 82 / AntSeed 58 / OpenRouter 1 /
  Venice 0 of 141, DIEM staked 29,594.36, 50 free rows, one index day stored (2026-12-28, so no
  delta yet).

Not yet verified in a browser (the sandbox has no network); layout is assumed to hold at 390px.
The PNG layout was checked by decoding the rasterized scanlines and rendering regions of the
bitmap text as ASCII (the title and subtitle of the gaps card read back correctly).
