# price-board — a live inference price board

What the same model costs on **Venice**, **OpenRouter** and **AntSeed**, in USD per 1M tokens, read
live from public lists, with a daily snapshot, a history chart and a JSON API for agents.

Deployed as Cloudflare Worker `app-price-board` (worker/index.js + public/index.html + D1 `DB`).

## What it shows

- **All matched models**: Venice in/out, OpenRouter in/out, AntSeed in/out (cheapest trusted seller),
  the cheaper place and the % gap. Sortable (tap a header) and searchable, mobile-first (390px).
- **Cheapest to run**: matched models ranked by the cheapest blended price any source offers.
- **What changed today**: price moves per source, models added/removed, DIEM supply/staked deltas,
  AntSeed seller count — diffed against the last earlier UTC-day snapshot in D1.
- **DIEM staked card**: `totalSupply()` and `totalStaked()` on the DIEM ERC-20 on Base, counts only
  (never a price). A failed read shows **unavailable**, never zero.
- **AntSeed section**: sellers, 24h buyers, 24h settled, models matched; says "unavailable" when the
  source doesn't answer.
- **Price history**: inline SVG chart per model from the stored daily snapshots. The empty state is
  honest: "history starts 12-28".
- **Data as of** stamp: every number carries its source and fetched time.

## Sources and units

| Source | URL | Unit handling |
| - | - | - |
| Venice | `https://api.venice.ai/api/v1/models` | `model_spec.pricing.{input,output,cache_input}.usd` already per 1M; text models only; parser also accepts numeric/string pricing shapes |
| OpenRouter | `https://openrouter.ai/api/v1/models` | `pricing.{prompt,completion,input_cache_read}` per token, ×1e6; `:variant` ids (`:free`, `:tee`) kept out of matching |
| AntSeed | `https://antseedstats.com/api/v1/prices?trusted=true&limit=1000` (+ one offset page) and `/network/summary` | CC BY 4.0, antseedstats.com; trusted, live listings only; cheapest listing per model; per-image/per-second offers skipped (no token price) |
| DIEM | Base `eth_call` on `0xF4d97F2da56e8c3098f3a8D538DB630A2606a024`, `0x18160ddd` (totalSupply), `0x817b1cd2` (totalStaked) | 18 decimals; 3 RPC fallbacks (mainnet.base.org, publicnode, llamarpc) |

`api.antseed.com` did not resolve and `network.antseed.com/stats` answered 522 when this was built
(2026-12-28), so AntSeed prices come from antseedstats.com, the community index, attributed on the
page. If it fails the section says so; it is never shown as zero.

### Matching

`worker/lib.js`: strip the vendor prefix (before the last `/`), lowercase, split a `:variant`
suffix, turn dots/underscores/spaces into dashes, then compare on letters+digits only
(`compactKey`). Exact compact key first; then a vendor-prefix match where the prefix is letters only
(`z-ai-glm-5-3` ↔ `glm-5.3`, `openai-gpt-6-astra` ↔ `gpt-6-astra`) and `e2ee-…` models never match
their non-e2ee twin.

### The one stated assumption

One blended price per source: **0.75 × input + 0.25 × output**, USD per 1M tokens. "Cheaper place"
and "% gap" are computed on that blend. Input and output are both shown in the table, and the page
says the blend is an assumption, so a different mix moves the winner.

## API (no key, CORS `*`)

Every JSON response carries `fetched_at` and its `source`. A failed read is `null`, never `0`.

| Route | Returns |
| - | - |
| `GET /api/prices` | every row: venice, openrouter, antseed, cheapest, priciest, gap_pct, vs_openrouter; plus counts, diem, antseed, errors |
| `GET /api/model?slug=gemini-4-carbon` | one model (accepts venice id, openrouter id, or slug) + its history |
| `GET /api/changes` | diff against the last earlier UTC-day snapshot: prices, added, removed, diem, antseed |
| `GET /api/cheapest?n=20` | matched models ranked by cheapest blended price |
| `GET /api/history?slug=gemini-4-carbon` | price per source per UTC day from snapshots |
| `GET /api/diem` | DIEM supply, staked, share_pct (counts only) |
| `GET /api/antseed` | AntSeed network summary |
| `GET /api/board` | everything the page shows, in one call |
| `GET /api/prices.csv` | the table as CSV |
| `GET /api/health` | which sources answered this request |

`?fresh=1` bypasses the 10-minute in-memory cache. Cache: 10 minutes per isolate; D1 snapshots: one
row per UTC day (`snapshots(day PRIMARY KEY, json, created_at)`), written on the first request of the
day and never rewritten that day.

## Tool for sale

`tool.json` declares one guard tool on this app, `model_price` (`app: "price-board"`, 0.01 USDC a
call): `worker/index.js` exports `tools.model_price({ slug })`, which returns one model's prices on
every source, the cheapest, the gap and DIEM counts. Deploy the app first, then `add_tool`.

## Files

- `worker/lib.js` — pure logic: parsing, matching, gaps, cheapest list, snapshots, diffs, DIEM parsing.
- `worker/index.js` — fetch handlers, upstream reads, D1, routes.
- `public/index.html` — the page (one inline script, nothing loaded from outside).
- `test/lib.test.mjs` — matching and diff logic on sample data (17 tests).
- `test/worker.test.mjs` — every route against stubbed upstreams and an in-memory D1 (12 tests).
- `test/page.test.mjs` — the page's inline JS against a DOM shim, incl. the failure states (4 tests).

```
npm test
```

## What was checked live at build time (2026-12-28 ~05:40Z)

- Venice list: `model_spec.pricing.input.usd` per 1M, e.g. `gemini-4-carbon` $5 / $25.
- OpenRouter list: per-token strings, e.g. `google/gemini-4-carbon` 0.000004 / 0.00002 → $4 / $20.
- antseedstats `/prices?trusted=true`: 1414 listings, 1000 per page, `offset` pages.
- Base eth_call: `totalSupply` → 37694.51 DIEM, `totalStaked` → 29594.09 (78.51% staked).

Not yet verified in a browser (the sandbox has no network); layout is assumed to hold at 390px.
