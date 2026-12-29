# price-board v8 — live inference prices, a daily price index, a daily cron, a /changes page, biggest movers, an inference-statistics page and embeddable badges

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

Deployed as Cloudflare Worker `app-runway` (worker/index.js + public/index.html + D1 `DB`).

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
| `GET /api/prices` | every priced row: venice, openrouter, antseed, surplus (reference, lowest, spot), cheapest, priciest, gap_pct, vs_openrouter; plus `free_rows`, counts, diem, antseed, surplus, errors |
| `GET /api/model?slug=gemini-4-carbon` | one model (accepts venice id, openrouter id, or slug) + its history |
| `GET /m/<slug>` | the same model as a server-rendered page: every source, cheapest, gap, inline SVG chart, watchlist toggle |
| `GET /api/changes` | diff against the last earlier UTC-day snapshot: prices, added, removed, diem, antseed |
| `GET /api/alerts` | the same diff as a flat alert list (each with its `/m/<slug>` url) |
| `GET /feed.xml` | Atom 1.0 feed of the day's changes, entries link to `/m/<slug>` |
| `GET /api/cheapest?n=20` | matched, priced models ranked by cheapest blended price |
| `GET /api/history?slug=gemini-4-carbon` | price per source per UTC day from snapshots (incl. the surplus spot ask) |
| `GET /api/watchlist?slugs=a,b,c` | the board rows for a comma-separated slug list, plus `missing` |
| `GET /api/stats` | on-chain inference stats: `gap_histogram` (5 buckets: `>=99%`, `90-99%`, `75-90%`, `50-75%`, `<50%`, counts add up to `total`), `pricing` (biggest gaps, avg/median gap, gaps_compared, cheapest, source_wins, ripe_for_checking), `cache_savings` (pairs, models, median/max % saved, by_source venice/openrouter, top deepest discounts), `diem` (supply, staked, share_pct, trend by stored day, unavailable/stale/reason), `antseed` (ok, sales_summary, sellers_total, sellers_read, top_sellers with share_24h_pct, `concentration` = top-1/top-3/top-10 share of 24h settled, organic and TEE counts, sellers read, trend), `surplus` (ok, reference_models, markets, models_matched, spot_matched, stats, `spot_stats` = median `live_discount_pct` across matched models, median sellers per spot market, markets count, top discounts), `index` (v6: `today`, `yesterday`, `delta`, `history` = up to 60 stored days, `days`, `from_day`, `to_day`, `stored_today`; each row: `day`, `median_gap_pct`, `avg_gap_pct`, `matched`, `free_rows`, `source_wins` = `{ venice, openrouter, antseed, surplus, total }`, `cheapest_blend_usd`, `median_cheapest_usd`, `diem_staked`, `total_models` = `{ venice, openrouter, antseed, surplus, surplus_markets, free_rows }`), plus `cards` (SVG urls), `cards_png` (PNG urls), `spread_card_png`, `cards_page`, `stats_page` and `badges` |
| `GET /api/gaps?n=8` | biggest % gaps between the cheapest and priciest priced source, with avg/median gap |
| `GET /api/sellers?n=10` | AntSeed sellers by 24h settled revenue, with 7d and lifetime revenue, models, reputation and share of the network's 24h settled volume |
| `GET /api/diem` | DIEM supply, staked, share_pct (counts only); `stale: true` + `read_at` when served from the last good read |
| `GET /api/antseed` | AntSeed network summary |
| `GET /api/surplus` | Surplus Intelligence read status |
| `GET /api/board` | everything the page shows, in one call (rows incl. free flagged, free_rows, cheapest, changes, diem_series, antseed_series, sparks, stats) |
| `GET /api/movers?n=12` | biggest movers since yesterday: largest price change per 1M tokens on any source vs the last stored UTC day snapshot, with from, to, delta_usd, pct, dir (up/down) and a /m/<slug> link (v6) |
| `GET /api/prices.csv` | the table as CSV (free rows flagged `free=1`, Surplus columns included) |
| `GET /api/health` | which sources answered, plus `cron`: `{ last_run_at, last_day, ok, age_hours, note }` from the latest `cron_runs` row (null fields before the first scheduled run) and `cron_schedule` (v8) |
| `GET /card/<name>.svg` | a 1200×630 stat-card SVG (`overview`, `index`, `gaps`, `diem`, `cheapest`, `antseed`, `surplus`, `sources`, `cache`, `spread`); `index` renders today's stored `price_index` row (median gap, matched, source wins bar + counts, lowest/median cheapest blend, DIEM staked, delta vs yesterday once a second day exists); unknown name → 404 with the list |
| `GET /card/<name>.png` | the same card as a PNG (`image/png`, 1200×630, `Cache-Control: public, max-age=600`), rendered from the same draw list — for posting without an image model |
| `GET /card/spread.png?slug=<slug>` | one model as four bars: the blended price per source (venice, openrouter, antseed, surplus spot) with its in/out price, cheapest marked. No `slug` uses the biggest-gap model; an unknown slug → 404 |
| `GET /cards` | gallery page with every stat card (SVG + PNG links, spread by slug) |
| `GET /stats` | server-rendered inference-statistics page (no client script): today's snapshot, the daily price index (history chart + index-vs-yesterday delta line), biggest movers since yesterday, inline SVG gap histogram, source wins, AntSeed on-chain concentration and top-seller bars, DIEM supply/staked + staked-over-time line from daily snapshots, Surplus spot discounts, the "what this is and isn't" note, copy-paste badge snippets |
| `GET /badge/site.svg` | shields-style SVG badge: "inference prices" + matched models and median gap (`image/svg+xml`, 10-min cache, CORS `*`) |
| `GET /badge/<slug>.svg` | shields-style SVG badge for one model: "`<source> cheapest $in/$out`" per 1M tokens; unknown slug → 404 JSON with the site badge hint |
| `GET /changes` | server-rendered page of every price change per UTC day across the stored snapshots (all four sources): date + count of changed prices and models, then model, source, old → new USD per 1M, % change, direction (rose / cut), link to /m/<slug>, day selector over the stored days, Atom link, per-source counts (a source not read on both days is unavailable, never 0). `?date=YYYY-MM-DD` shows one day (v8) |
| `GET /sitemap.xml` | sitemap: home, /stats, /changes, /llms.txt and every /m/<slug>, absolute URLs from the request origin, lastmod = today (v6/v8) |
| `GET /llms.txt` | plain-text description of the board, all endpoints, units, the blend and attribution |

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
  model page renderer, the Atom feed, the CSV and `llms.txt`.
- `worker/stats.js` — the on-chain inference statistics layer (pure): AntSeed summary + seller
  parsing and shares, `antseedConcentration`, biggest gaps, `gapHistogram`, source wins, DIEM and
  AntSeed trend by stored day, per-model sparkline series, Surplus market aggregates,
  `surplusSpotStats`, `cacheSavings`, and `inferenceStats` (what `/api/stats`, `/stats` and the
  cards read).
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
- `worker/index.js` — fetch handlers, upstream reads (5 RPC DIEM chain), D1 (`snapshots` +
  `price_index` + `diem_last` + `cron_runs`), routes (the card route hands `{ ...stats, index }` from one
  `statsFor` read to `statCardSvg`/`statCardPng`, so `/card/index.*` and `/api/stats` show the same
  index row), the `scheduled()` daily cron job (v8), the `model_price` tool.
- `wrangler.toml` — the configuration of record: `name = "app-runway"`, `main = "worker/index.js"`,
  `[triggers] crons = ["5 0 * * *"]`. **Not what ships**: the guard deploys through the Script Upload
  API, which has no `triggers` field, so the schedule is registered once with
  `PUT /accounts/{account_id}/workers/scripts/app-runway/schedules` (see *What's new in v8*).
- `public/index.html` — the page (one inline script, nothing loaded from outside).
- `test/lib.test.mjs` — matching, Surplus parsing, free filter, DIEM fallback, page/feed/llms (27).
- `test/stats.test.mjs` — stats layer, charts, badges and stat cards: AntSeed, gaps, histogram,
  concentration, spot stats, wins, trends, sparks, cache savings, every chart/badge, the `/stats`
  page renderer, failed reads stay null/unavailable, the v6 index card (median gap, matched,
  source wins bar + counts, median cheapest, delta vs yesterday with the source whose wins moved
  most, an honest missing-wins state) (35), plus v8: priceChanges, sourcePresence, dayChanges and the /changes page renderer (no changes / unavailable / unknown day).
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
  empty state, and the v7 data-integrity regressions (a failing Surplus spot read with and without a last good read; the spot columns migrated on a pre-v7 table; the v6 fallback on a table that cannot be altered) (56), plus v8: /api/health.cron, scheduled() writing the day snapshot + index row and recording cron_runs, a failed run recorded ok:0, /changes and ?date=, the no-change and unavailable cases, and the spot_ok regression.
- `test/page.test.mjs` — the page's inline JS against a DOM shim, incl. failure states (11).
- `test/smoke.mjs` — boots the worker against stubbed upstreams + in-memory D1 and checks every
  route answers 200 and the v2/v3/v4/v5 markers are in the bodies (SVG chart, Atom entries, alerts,
  DIEM last-good on RPC failure, free rows split, stats, every stat card, a failed card never 0,
  `/stats` with inline SVG charts and badge snippets, both badges, extended `/api/stats`, and the
  v6 markers: one `price_index` row per day, the index history + delta, `/api/movers`, `/sitemap.xml`,
  `/stats` with the index panel and the movers section, `/card/index.svg` + `.png` rendering today's
  index row with its source wins and delta, `llms.txt` documenting the index fields + `/api/movers`
  + `/sitemap.xml`, and the 404 endpoint list naming both). `npm run smoke`.

```
npm test        # lib + stats + draw + worker + page
npm run smoke   # every route end to end (SVG and PNG cards, zlib decode)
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
