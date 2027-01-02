// worker/mcp.js — v11: the Model Context Protocol (MCP) endpoint for AI agents.
// Pure envelope + tool catalogue: JSON-RPC 2.0 over HTTP POST (Streamable HTTP transport, JSON
// responses only — no SSE), tool JSON Schemas, and the GET /mcp description. The tool bodies live
// in worker/index.js, where the board data functions and the 10-minute cache are.
//
// Transport rules (MCP 2025-06-18 Streamable HTTP, JSON-only):
//   POST /mcp   one JSON-RPC message or a batch array; a request gets one JSON object back, a
//               notification (no id, e.g. notifications/initialized) gets HTTP 202 with no body
//   GET  /mcp   a small JSON (or HTML when Accept: text/html) description of the endpoint + tools
//   errors      -32700 parse error, -32600 invalid request, -32601 unknown method, -32602 bad params
// A bad tool name or bad tool args is a tools/call RESULT with isError:true (an honest message),
// not a protocol error; a failed upstream read inside a tool is `unavailable: true`, never 0.

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const MCP_SERVER_INFO = { name: 'inference-price-board', version: '1.0.0' };

/** v29: the board's own version, reported in the v1 MCP server card (/mcp/server-card). Kept in
 *  step with package.json's version — test/v29.test.mjs asserts the two match. */
export const BOARD_VERSION = '60.0.0';

/** Official MCP Registry domain-verification key (GET /.well-known/mcp-registry-auth): the raw
 *  32-byte Ed25519 public key (base64); the matching private key signs a timestamp for server.json. */
export const MCP_REGISTRY_HTTP_PUBKEY = ['FyPfm6HfOV1e', '27d7EanW9UmW', 'HyvClBQEy27C', 'zPfoRp0='].join('');
/** The exact marker body: v=MCPv1; k=ed25519; p=<pubkey> and a trailing newline. */
export const MCP_REGISTRY_AUTH_MARKER = `v=MCPv1; k=ed25519; p=${MCP_REGISTRY_HTTP_PUBKEY}\n`;

/** v29: the one-line description shared by the AI Catalog entry and the v1 server card. */
export const BOARD_CATALOG_DESCRIPTION =
  'Live AI inference prices per 1M tokens across Venice, OpenRouter, AntSeed, DeepInfra and Surplus, which venue is cheapest most often (venue leaderboard), the inference price index of a fixed popular-model basket day by day, the day\'s named finding (one popular model, its cheapest venue and what changed), the cache-aware cost estimator (what a model costs to run per month, per venue), daily price changes, DIEM staked counts. Read-only, keyless, free.';

/** v29: the AI Catalog (GET /.well-known/ai-catalog.json) and the v1 MCP server card
 *  (GET /mcp/server-card) — the discovery pair MCP directories such as PulseMCP read. */
export const AI_CATALOG_SPEC_VERSION = '1.0';
export const AI_CATALOG_ENTRY_TYPE = 'application/mcp-server-card+json';
export const MCP_SERVER_CARD_V1_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
export const MCP_CARD_NAME = 'live.automato/price-board';
export const BOARD_DISPLAY_NAME = 'Inference Price Board';
export const BOARD_CANONICAL_ORIGIN = 'https://app-runway.automato.workers.dev';

/** v43: agent-discovery routes for MCP directories — GET /.well-known/ai-catalog.json (the AI
 *  Catalog, ARD specVersion 1.0) and GET /.well-known/mcp-server-card.json (a PulseMCP-style MCP
 *  Server Card, $schema v1). Both are static JSON built from the same mcpEndpointUrl() and
 *  MCP_PROTOCOL_VERSIONS constants as every other card, so they cannot drift. */
export const BOARD_DISCOVERY_DESCRIPTION =
  'Live AI inference prices per 1M tokens for the same model on Venice, OpenRouter, AntSeed, DeepInfra and Surplus, daily price changes and DIEM counts. Keyless, read-only MCP.';
export const AI_CATALOG_ENTRY_PATH = '/.well-known/mcp-server-card.json';
export const AI_CATALOG_ENTRY_ID = 'price-board';
export const MCP_DIRECTORY_CARD_NAME = 'dev.workers.automato.app-runway/price-board';
export const MCP_DIRECTORY_CARD_VERSION = '1.0.0';
export const PULSEMCP_META_KEY = 'com.pulsemcp/remotes';

/** v29: the one place the /mcp endpoint URL is built, so the JSON-RPC endpoint, the server cards
 *  and the AI Catalog can never point at different addresses. */
export const mcpEndpointUrl = (origin = '') => `${String(origin ?? '').replace(/\/+$/, '')}/mcp`;

/** v29: the base URL used by the catalog and the v1 card: the request origin, or the canonical
 *  board host when none was given (so the documents always carry absolute URLs). */
const catalogBase = (origin = '') => String(origin ?? '').replace(/\/+$/, '') || BOARD_CANONICAL_ORIGIN;

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

export const MCP_INSTRUCTIONS =
  'Live AI inference prices in USD per 1M tokens for the same model on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, plus DIEM supply/staked counts (never a price). Every read is live with a 10-minute cache. A failed upstream read is reported as unavailable (null), never 0. blended = 0.75 x input + 0.25 x output. No key required.';

/** The tools an MCP client sees at tools/list. 13 tools (v30 added venue_leaderboard, v31 added
 *  inference_index, v33 added daily_finding, v35 added cost_to_run, v37 documents its tokens_in /
 *  tokens_out / days arguments, v38 added price_history, v40 added venue_spread, v46 added
 *  cleared_volume — what buyers actually settled on AntSeed, next to the asks), each with a JSON
 *  Schema inputSchema. */
export const MCP_TOOLS = [
  {
    name: 'get_model_price',
    description:
      'What one AI model costs per 1M tokens on every source: Venice, OpenRouter, AntSeed, DeepInfra (its public list, USD per 1M = cents per token x 10000; its cached-input price is the input price x rate_per_input_token_cached, a rate multiplier where 0.2 = 20% of input, and null when the rate is null, 0 or above 1) and Surplus Intelligence (reference price, lowest listed provider, and the live spot best ask), with each source input/output/blended price, the cheapest source, the priciest, the % gap, prompt-cache prices where listed, and per-row freshness (each source read time, oldest source + age, stale sources). cheapest compares posted list prices (plus the Surplus trusted spot ask); cheapest_including_spot is the same comparison with the Surplus live spot best ask (best_input_per_1m / best_output_per_1m, any seller) added as a candidate — source "surplus-spot", spot: true when it wins — and is what to read when the spot ask could be cheaper. The result also carries `answer`: one plain-text sentence with the posted-price cheapest and, when the live spot best ask is cheaper, the surplus-spot blend (a live per-offer ask that may not be fillable at that size). v26: the model object also carries `posted_cheapest` (the cheapest POSTED VENUE list price alone: Venice, OpenRouter, DeepInfra, Surplus reference list — never an AntSeed seller offer and never a live spot ask), `antseed_offer` (the cheapest paid AntSeed seller offer as its own object {seller, input, output, blend, note}, labeled as one seller offer, not fillable or verified, never the rank key; null when there is none) and `spot_ask` (the live Surplus spot best ask as its own object, null when the model has none), so a reader never has to guess which of them a price is. The Surplus spot block carries sellers_this_model (upstream num_sellers, sellers on this model), seller_count and healthy_seller_count (upstream fields: healthy_seller_count is counted per provider and can exceed sellers_this_model, so it is not a subset), a counts_note, and depth (total_cap, discounted_liquidity_raw, discounted_liquidity_offer_count, uncapped_discounted_offer_count — raw upstream figures with no documented unit (Surplus prices on this endpoint are micro-dollars per 1M tokens), so never read as USD, and NOT a fillable quote: this endpoint publishes no per-offer remaining size). A free ($0) listing is flagged and kept out of cheapest and gap. v21: the result carries `spot_note`, the definition of a `spot: true` flag — spot = the live Surplus Intelligence spot best ask from /api/markets, which varies per offer and is not a posted list price; a non-spot row is a posted list price from the venue\'s public price list. Give a model slug or name, e.g. "gemini-4-carbon" or "Gemini 4 Carbon"; a Venice id or an OpenRouter id (google/gemini-4-carbon) also resolves. An unknown model says "not found" — never a zero.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'model slug or name, e.g. gemini-4-carbon or "Gemini 4 Carbon" (a Venice id or an OpenRouter id like google/gemini-4-carbon also resolves)' },
        slug: { type: 'string', description: 'alias of model: a model slug, e.g. gemini-4-carbon' },
      },
      anyOf: [{ required: ['model'] }, { required: ['slug'] }],
    },
  },
  {
    name: 'cheapest_models',
    description:
      'Matched, priced models ranked by the cheapest POSTED VENUE list price only: Venice, OpenRouter, DeepInfra and the Surplus reference price list (lowest provider listed); USD per 1M tokens, blended = 0.75 x input + 0.25 x output, sorted on the unrounded blended price so close ranks never swap on rounding, with the winning venue, each venue price and the per-row freshness. v26: AntSeed\'s cheapest seller offer is ONE SELLER\'S OFFER, not a venue list price, so it is never the rank key: each model keeps its `antseed` column and carries a separate `antseed_offer` field {seller, input, output, blend, note} labeled as one seller\'s offer, not fillable or verified; the payload carries `antseed_offer_note`. v25: the Surplus live spot ask is a per-offer ask, not a list price, so it is returned in its own `spot_ask` field on each model (null when the model has none) and never moves a model up the list; `cheapest_including_spot` is still carried as the comparison that adds it. `rank_key` says which key was ranked on. Optional: n (1-50, default 10), max_price (only models whose cheapest posted venue blended price is at or below it), modality (the board tracks text models only). Free ($0) listings are never ranked. v21: the result carries `spot_note`, the definition of a `spot: true` flag on spot_ask or cheapest_including_spot — spot = the live Surplus Intelligence spot best ask from /api/markets, which varies per offer and is not a posted list price; a non-spot row is a posted list price from the venue\'s public price list, and an antseed_offer is one seller\'s offer.',
    inputSchema: {
      type: 'object',
      properties: {
        n: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'how many models to return (1-50, default 10)' },
        max_price: { type: 'number', minimum: 0, description: 'only models whose cheapest POSTED venue list blended price is at or below this, USD per 1M tokens (neither an AntSeed seller offer nor the Surplus live spot ask is the rank key)' },
        modality: { type: 'string', enum: ['text'], default: 'text', description: "the board tracks text models only; 'text' is the only modality" },
      },
    },
  },
  {
    name: 'price_changes',
    description:
      "One UTC day's price changes across every stored day snapshot (sources: venice, openrouter, antseed, deepinfra, surplus): each changed price with slug, model name, source, field (input/output), the old and new USD per 1M, the % change and the direction (up/down), plus models added or removed, DIEM counts and the per-source compared/unavailable status. Every listed change is a row present in BOTH stored days (per-row presence), so its old and new price sit on the same row. Optional date (YYYY-MM-DD) picks a stored day; default is today against the previous stored day. Coverage alarm (two gates in series): `coverage` {coverage, overlap, smaller_day, threshold 0.9, alarm, dropped, added, rule, naming_rule, label} and `gates` {per_row: always, aggregate, state} — below 90% of the smaller day matched on both days the day total (`counts`, `changes_count`) and the gap are null, never 0, and gaps.suppressed is true, while the row-backed changes stay listed. A day with nothing changed says \"no changes\"; a day with no stored snapshot says unavailable, with the days that are stored — never a fake zero. Last-changed per (model, source) row: `last_changed` {day, rule, note, stored_days, counts: {rows, changed_today, flat, no_history, oldest_unchanged_since}, rows_total, rows_truncated, rows[]} from every stored snapshot — each row has last_changed (the most recent stored day its price differed from the previous stored day that held it; the first stored day for a row that never moved; null for a row with no earlier stored day), days_flat, unchanged_since (set only on a flat row: the row did NOT change on the day shown), changed_today and history_days. Each row in `changes` moved on the day shown, so its last_changed is that day and unchanged_since is null. v21: every row in `changes` carries `spot: true|false` and the response carries `spot_note`: spot = the live Surplus Intelligence spot best ask from /api/markets, which varies per offer and is not a posted list price; a non-spot row is a posted list price from the venue's public price list.",
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'UTC day YYYY-MM-DD to diff against the previous stored day; default today' },
      },
    },
  },
  {
    name: 'price_index',
    description:
      "Today's daily inference price index row and how it moved against yesterday: median and average % gap between the cheapest and priciest source across matched models, matched model count (split all-fresh / stale-flagged), free rows, which source is cheapest how often (source wins), the lowest and median cheapest blended price, DIEM staked, priced model counts per source, whether the Surplus live spot market was in the row (spot_ok), the delta vs yesterday, and up to 60 stored daily rows. A failed source is null, never 0.",
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'diem',
    description:
      'DIEM on Base as counts only: total supply, total staked, the % staked, whether the read is live or a stale last-good read (with its age), and the staked-over-time series from stored daily snapshots. Never a token price.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'venue_leaderboard',
    description:
      "Which AI inference venue is cheapest most often, across the board's whole model list, computed from a STORED day snapshot (no live source read). The set: canonical models with a posted list price on at least min_venues (default 2) of Venice, OpenRouter, AntSeed, DeepInfra and Surplus — the Surplus LIVE SPOT ASK is never in the rank. Pricing rule: Surplus is priced by surplus.lowest (the cheapest provider behind it), falling back to surplus.reference when no lowest provider is listed; AntSeed counts as a venue, but its row is ONE SELLER'S ASK (its cheapest paid trusted listing), not a posted list price. Input and output prices are scored separately (basis, default input: whichever basis you pick is what the top-level models_compared and venues mirror; bases always carries both). For each basis: cheapest = the lowest positive price across the venues that list the model (rounded to 6 decimals; an exact tie counts as tied and every tied venue gets the cheapest). Per venue: models_listed (denominator = models in the set where that venue has a finite positive price; a missing price is never $0), cheapest_count, share_cheapest_pct (1 decimal), median_premium_over_cheapest_pct (median of price/cheapest - 1 as a percentage, null when none), over_2x_count, where_it_wins (up to 5 models where it is cheapest). Top level: generated_at, read_at (the snapshot timestamp), snapshot_day, min_venues, basis, models_compared, venues ranked by share_cheapest_pct desc, bases, snapshot {day, read_at, snapshot_url} (GET snapshot_url — /api/prices?snapshot=<day>&read_at=<ISO> — serves the exact stored rows ranked, so a checker can recount), tables {all_venues, posted_list_only} (posted_list_only is the same leaderboard WITHOUT AntSeed: posted list prices only, Venice, OpenRouter, DeepInfra, Surplus), pricing_rule (the full rule written down: per-venue rules; Surplus priced by surplus.lowest falling back to surplus.reference; AntSeed = one seller's ask, not a list price; posted_list_only; ties counted for every tied venue; a missing or not-listed price is never $0; the Surplus spot ask excluded; share_cheapest_pct = cheapest_count / models_listed * 100; min_venues; plus surplus_lowest_below_reference = the computed count of Surplus rows on this snapshot where lowest < reference, per basis, or recorded:false with a reason on a snapshot stored before v34), recount (the exact steps, the pinned request GET /api/prices?snapshot=<day>&read_at=<ISO>, the fields to compare — venue, basis, cheapest_count, models_listed aka models_with_price, share_cheapest_pct — the tie rule and the denominators, so a checker gets the same numbers without inferring anything), note. tables.posted_list_only is the same leaderboard computed with AntSeed excluded (posted list prices only: Venice, OpenRouter, DeepInfra, Surplus). Optional: basis (input | output), min_venues (1-5). No snapshot or no comparable model is an error, never a payload of zeros. Same JSON as GET /api/leaderboard.",
    inputSchema: {
      type: 'object',
      properties: {
        basis: { type: 'string', enum: ['input', 'output'], default: 'input', description: 'which price basis to score: input (default) or output prices; the top-level venues mirror it and bases carries both' },
        min_venues: { type: 'integer', minimum: 1, maximum: 5, default: 2, description: 'a model is compared only when at least this many of the five venues list a posted price for it (1-5, default 2)' },
      },
    },
  },
  {
    name: 'inference_index',
    description:
      "The inference price index: what a fixed basket of the most widely listed popular models costs, day by day, from the board's stored daily snapshots (no new fetch). Per stored UTC day: the headline (input_usd and output_usd = each basket model's cheapest posted list price across the venues that list it, summed over the basket; an exact tie counts once), and per venue (Venice, OpenRouter, AntSeed, DeepInfra, Surplus's posted list price — the Surplus live spot ask is never used) models_covered, coverage_pct, input_sum_usd, output_sum_usd, mean_input_usd and mean_output_usd (the coverage-normalised cost: the sum divided by the basket models that venue lists; null when it lists none, never $0). Top level: generated_at, read_at, snapshot_day, basket ('popular'), min_venues (default 3), basket_size, basket_models (each with the venues that list it), basket_skipped (candidates not in the basket, with a reason), headline, venues (today's), change_1d and change_since_first (each {against_day, days_back, models_priced, input, output} with from_usd, to_usd, delta_usd, pct, or null + a reason string when there is no earlier stored day or the basket coverage differs — never 0), history (one entry per stored day), days, note. Optional: basket ('popular', the only basket), min_venues (1-5, default 3). No snapshot or no basket model is an error, never a payload of zeros. Same JSON as GET /api/index.",
    inputSchema: {
      type: 'object',
      properties: {
        basket: { type: 'string', enum: ['popular'], default: 'popular', description: 'the fixed basket of popular models to price; only "popular" is defined' },
        min_venues: { type: 'integer', minimum: 1, maximum: 5, default: 3, description: 'a basket model needs a posted list price on at least this many of the five venues (1-5, default 3)' },
      },
    },
  },
  {
    name: 'daily_finding',
    description:
      "The day's named finding — one popular model, ready to post, computed ONLY from the board's stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read). Returns: day, read_at, snapshot_url (the pinned URL that serves the exact rows used), pinned (true when ?day asked for a stored day) + pinned_note (which snapshot day and read_at the finding was computed from), model {name, slug, card_url (a code-made 1200x630 PNG of the model's five-venue prices), card_svg_url, model_page_url}, venues (all five venues in board order: {venue, label, listed, posted_list, kind, input_usd, output_usd}; kind is 'posted_list' for Venice, OpenRouter, DeepInfra and Surplus and 'ask' for AntSeed — ONE SELLER'S ASK, never a posted list price; a venue that does not list the model is listed:false with input_usd/output_usd null and note 'not listed', never $0), cheapest (the lowest input across all five venues, AntSeed's ask included: {venue, label, input_usd, output_usd, tied, tied_with, kind}), cheapest_posted_list (v36: the lowest POSTED LIST input among Venice, OpenRouter, DeepInfra and Surplus ONLY — AntSeed excluded; kind 'posted_list'; null when no posted-list venue lists the model), cheapest_including_asks (v36: the lowest input across all five venues with AntSeed's seller ask included: {venue, label, input_usd, output_usd, tied, tied_with, kind: 'ask'|'posted_list', includes_asks: true, venues_considered}), next_cheapest, next_posted_list, priciest, spread_pct (cheapest vs the next cheapest distinct input; 0 when every listing venue posts the same input price), spread_max_pct (cheapest vs the most expensive input), spread_posted_list_pct (the same gap over the posted-list venues), venues_listed, change {vs_day, cheapest_venue_changed, cheapest_posted_list_changed, previous_cheapest, previous_cheapest_posted_list, moved_venue (v36: the venue that moved that best explains the day: {venue, label, input {from, to, pct, direction}|null, output {...}|null, cheapest_set_change}), moved_venues (every venue that moved, board order), moved_venue_rule, moves [{venue, label, field, from, to}], venues_added, venues_removed, reason?} (the change flags are null with a reason when there is no earlier stored day or the model is not listed then), skipped (v36: candidates the power-of-10 guard skipped: [{slug, model_name, venue, venue_label, prev {input, output}, cur {input, output}, k_in, k_out, same_k, reason: 'exact_power_of_10_both_sides', rank}]), power_of_10_guard {rule, reasons, skipped_entries, candidates_skipped, all_candidates_skipped, tolerance, days, note?} (a candidate is skipped when any venue's input AND output both moved by an exact power of ten between the two stored days — cur / prev = 10^k, k a non-zero integer, relative tolerance 1e-6 — a decimal slip or unit mismatch in one stored row, not a repricing; the picker falls back to the next candidate in the same order), power_of_10_scan {days, rows_compared, count (null with a reason when there is no earlier stored day), listed (capped at 25), capped, cap} (every model x venue row across ALL models in the two stored days that moved the same way), v39 BOTH-DAY CONTRACT: venues are compared ONLY when listed on BOTH stored days (a venue recorded on one day only is in change.venues_added / venues_removed and is never a price change); change.cheapest_posted_list_change_kind is one of moved | tie_added | tie_removed | set_changed_same_price | unchanged | no_comparison (a growing tie at the same cheapest price is 'tie_added', never 'changed'); a model is picked ONLY when the cheapest posted-list price itself moved on a posted-list venue stored on both days — otherwise pick is null, model is null, headline is null, change is null and reasons[] (with reasons_detail) says why: no_earlier_stored_day, no_both_day_posted_list_venue, no_both_day_venue_cheapest_move, tie_added_only, venues_added_unpriced, coverage_growth, unchanged, all_candidates_skipped_by_power_of_10_guard; moved_venue is named only when its own price moved and it was in the cheapest set on one of the two days; coverage {days, models, venues {<venue>: {rows_prev_day, rows_today, rows_both_days, appeared_today, disappeared_today, rows_change_pct, source_today, unavailable_today, lost_today, lost_reason, rows_lost}}, venues_lost {count, venues, labels, unavailable, empty, affects_cheapest_set, affects_including_asks, affected_models, reason}} shows per venue the rows stored on the previous day, on today and the overlap (rows_prev_day 0 + rows_today > 0 = appeared_today, not a change), and v45: venues_lost is the counted coverage-loss line — the venues that had rows on the baseline day and none today (rows_today 0), split into unavailable (the stored snapshot's own metadata records the source did not answer: lost_reason 'source_unavailable') and empty (source answered, 0 rows stored: lost_reason 'no_rows_today'), with affected_models and a reason when a lost venue was in the baseline day's cheapest set for a basket model (a lost venue is not a both-day venue: never compared, never a price change; reason code lost_venue_affects_cheapest_set when nothing was picked); v48: coverage.per_venue carries each venue's own read time and age (read_at, read_date, age_days, fresh_today, stale, carried, carried_from_day, last_fresh_day, read_source, with today and prev_day blocks), coverage.venues_stale is the priced_but_stale line — venues with priced rows today whose rows are carried from an older read (read_date older than the snapshot day, or the snapshot metadata marks the read stale/carried): count, venues, labels, state 'priced_but_stale', reason_code 'stale_venue_carried_rows', not_newly_added, not_lost, affected_models, rows_affected, affects_cheapest_set, affects_including_asks and reason (a priced_but_stale venue is not back — not newly added — and not stale-lost — not lost: it has priced rows today, just not a fresh read of this day; its stored rows still take part in the comparison), and reasons[] carries stale_venue_carried_rows when nothing was picked and a stale venue was in today's cheapest set; pick mirrors model (null when nothing was picked), pick_kind is 'both_day_venue_cheapest_move' or null, baseline_day is the stored day compared against, fallback_model is the top-ranked basket model (NOT a pick, for /history) when nothing was picked, both_day_rule states the rule; headline (a one-line, under-280-char, voice-safe string ready to post — NULL when pick is null: names the venue that moved and the move, says 'posted list' only for posted-list venues and 'seller ask' for AntSeed; AntSeed is never called a posted list), pricing_rule (v36: the rule in words — AntSeed = seller asks, excluded from posted-list comparisons; Surplus = surplus.lowest falling back to surplus.reference; missing = 'not listed', never $0; prices USD per 1M tokens), basis, pick_rule (how the model was picked: the fixed popular basket, then (1) v39: the cheapest posted-list price moved on a venue listed on BOTH stored days, then (2) largest input spread between the cheapest and the most expensive venue, then the fixed basket order, with the power-of-10 guard before a candidate is picked; without a (1) nothing is picked), runners (the next 5 models in the same order, guard-skipped candidates left out), models_ranked, note. Optional: day or snapshot (YYYY-MM-DD) pins a stored day, read_at (ISO) pins the stored snapshot read at that instant — the stored day before it is the change baseline. No stored snapshot is an error (503), a pinned day or read_at that is not stored is an error (404) — never zeros. v41: card_url / card_svg_url are the code-drawn 1200x630 finding card for this stored snapshot (GET /card/finding.png | .svg, optional ?snapshot=<day> / ?read_at=<ISO>, the same stored-snapshot payload, no image model). v49: when the pick's cheapest venue (cheapest / cheapest_including_asks, tied venues included) is in coverage.venues_stale, pick_venue_stale is true, pick_stale is {venue, label, read_date, age_days} and reasons_detail carries pick_venue_price_carried. v50: the route is guarded — every D1 read is bounded at 4000 ms, and a hang or a throw answers either the cached finding with stale:true and its original read_at or HTTP 200 {ok:false, unavailable:true, error:'timeout'|'d1_read_failed'|'upstream_failed'|'bad_payload'|'unavailable', read_at:null, source, day, baseline_day}, a short class only and never raw upstream text. v51: rows_compared (the both-days priced-model intersection, = coverage.models.rows_both_days) is printed beside every change count — change.rows_compared, change.moves_count, change.moved_venues_count, change.counts_wording, change_counts {rows_compared, basket_models_compared, basket_models_with_posted_list_move, picked_model_venues_changed, wording}, power_of_10_guard.rows_compared, runners[].rows_compared and coverage.venues[<venue>].rows_changed of rows_compared (rows_changed_pow10 apart) — so a reader sees N changed of M compared; coverage.sole_source gives, per venue, the count and list ({slug, key}) of models priced ONLY on that venue today with its label, wording and exposure note (if that venue went unavailable the board would have no price for them), computed from today's snapshot only; all additive. v56 QUIET-DAY FALLBACK: when no basket model's cheapest posted-list price moved on a posted-list venue stored on BOTH stored days, the finding still names ONE basket model instead of leaving model null — the one with the WIDEST both-day posted-list spread between its cheapest and next-cheapest posted-list venue (Venice, OpenRouter, DeepInfra, Surplus ONLY: AntSeed's seller ask and Surplus's live spot ask are excluded, a free row is not a price) among venues listed on BOTH stored days; fresh venue reads rank ahead of a carried/stale read, then the widest spread_pct, then the basket order; a model whose both-day posted-list venues all tie (no next-cheapest venue) or with fewer than two both-day posted-list venues is never named. Additive keys: pick_kind 'quiet_day_spread', pick_reason 'no_price_moved_widest_gap', model, venues (both-day posted-list venues with in/out prices), cheapest, cheapest_posted_list, next_cheapest, next_posted_list, spread_pct, change null (a named GAP, never a price change), reasons carries quiet_day_fallback, quiet_day {rule, pick_kind, pick_reason, reason_code, vs_day, multiple, spread_pct, cheapest_venue, next_venue, fresh, stale_venues, both_day_post_list_venues, basket_models, basket_models_eligible, basket_models_with_spread, change:null}; pick_venue_stale / pick_stale flag a carried/stale cheapest venue exactly as on a change pick (reasons_detail carries pick_venue_price_carried). v58: a posted-list venue stored on both days (Venice, OpenRouter, DeepInfra, Surplus posted list — AntSeed's seller ask and the Surplus spot ask excluded) repricing the model's input OR output is a change pick too: pick_kind 'posted_list_venue_price_move', pick_reason 'posted_list_venue_price_moved_on_both_day_venues', named_move {venue, label, field, from, to, pct, direction} (the biggest posted-list move on the picked model), change.named_move and change.posted_list_moves; ranking is (1) cheapest posted-list price moved, (2) any posted-list venue input/output move (largest |pct| first), (3) largest input spread, (4) basket order; the quiet-day fallback is used only when no basket model has a posted-list move at all. v59: the pick is the top of ONE posted-list move pool across ALL models (basket and non-basket alike), ranked largest absolute % change first, ties by largest absolute USD per 1M delta, then model slug (direction is not a factor), so the pick is the biggest posted-list move of the day, matching /api/daily-brief\'s biggest; posted_list_move_pool {ranking, models, basket_models, outside_basket_models, top} carries the pool. A genuine both-day move still wins (pick_kind both_day_venue_cheapest_move, no quiet_day block); with no earlier stored day or no qualifying model, pick, model and headline stay null. Same JSON as GET /api/finding.",
    inputSchema: {
      type: 'object',
      properties: {
        day: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'a stored UTC day YYYY-MM-DD to pin; default the latest stored day (the stored day before it is the change baseline)' },
        snapshot: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'v41: the same stored UTC day as day, named the way /api/prices names it' },
        read_at: { type: 'string', description: 'v41: an ISO timestamp — pins the stored snapshot read at that instant (e.g. 2026-12-31T00:11:31.740Z)' },
      },
    },
  },
  {
    name: 'cost_to_run',
    description:
      "What a named model costs to run for a workload, cache-aware, on each of the five venues — computed ONLY from the board's stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read). Give model (a slug in the stored snapshot; popular basket spellings resolve too) plus optional calls_per_day (default 100), tokens_in_per_call (default 20000), tokens_out_per_call (default 2000) and cache_hit (0..1, default 0: the share of INPUT tokens served from the venue's prompt cache). Returns: day, read_at, snapshot_url (the pinned read of the exact rows used), pinned, model {slug, name, key, model_page_url, card_url (a code-made 1200x630 PNG of the estimate: /card/cost/<slug>.png, with cache_hit and calls_per_day in its query when non-default), card_svg_url, price_card_url}, workload {calls_per_day, tokens_in_per_call, tokens_out_per_call, cache_hit, days: 30, tokens_in_per_day, tokens_out_per_day, cached_input_tokens_per_day, fresh_input_tokens_per_day}, assumptions, venues (all five, ranked cheapest to most expensive by monthly_usd, unlisted venues last: {venue, label, listed, rank, input_usd_per_1m, output_usd_per_1m, cached_input_usd_per_1m (the cached-input price the venue's posted list publishes, or null — never $0; Venice, OpenRouter and DeepInfra publish one; AntSeed and Surplus publish none), cached_input_published, input_basis ('cached' when a cached-input price is applied to cache_hit of the input tokens, else 'list'), input_cost_daily_usd, output_cost_daily_usd, daily_usd, monthly_usd (30 days), tied_with, saving_vs_priciest_monthly_usd, saving_vs_priciest_pct, note?}), ranking (listed venues cheapest first), venues_listed, cheapest {venue, label, monthly_usd, daily_usd, tied, tied_with} (ties counted: venues with the same monthly_usd share a rank), priciest, saving {monthly_usd, pct, vs, basis} (cheapest vs the most expensive listed venue; null with a reason when fewer than two venues list the model), cache {hit, venues_with_cached_price, venues_without_cached_price, cached_input_keys, note}, basis (the pricing rule: posted list prices only, the Surplus live spot ask excluded, AntSeed = one seller's ask, a cached-input price only where published, a missing venue never $0, ties counted), note. A venue that does not list the model is listed:false with null prices and costs (never $0). v37 adds: tokens_in and tokens_out accepted as aliases of tokens_in_per_call / tokens_out_per_call; days (default 30, 1..365) for total_usd = daily_usd x days (monthly_usd stays daily_usd x 30); top-level slug, params (every argument echoed with its defaults), snapshot {day, read_at, snapshot_url, pinned}, days, assumptions_list (the assumptions as an ordered list of strings), pricing_rule (the rule in words), cheapest_posted_list (the cheapest venue among Venice, OpenRouter, DeepInfra and Surplus only — AntSeed excluded, null with a reason when none lists the model), most_expensive, savings_percent ((most_expensive - cheapest) / most_expensive x 100 across the priced venues), diem_to_stake_per_day (ceil of the cheapest daily_usd: 1 staked DIEM buys about $1 a day of inference credit) and diem {rule, per_day, basis, note}; every venue row also carries pricing ('posted_list' | 'ask' — AntSeed is always 'ask'), input, output, cached_input_price, cache_rate_available (false where the venue publishes no cached-input price: cache_hit then bills every input token at the posted input price, never an assumed discount), cache_rate_note, total_usd, days, cheapest (true for every venue tied at rank 1) and reason ('not listed') when missing. Optional day (YYYY-MM-DD) pins a stored day. A missing model, a bad number or an unknown model is a tool error (400 with the known slugs as a hint on the HTTP route), no stored snapshot is an error (503) — never zeros. Same JSON as GET /api/cost.",
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'the model slug to price, e.g. "gemini-4-carbon" (a popular basket spelling such as "gpt-4o-mini" resolves too)' },
        calls_per_day: { type: 'number', minimum: 1, maximum: 1000000000, default: 100, description: 'calls per day (default 100)' },
        tokens_in: { type: 'number', minimum: 0, maximum: 10000000, default: 20000, description: 'v37: input tokens per call (default 20000); tokens_in_per_call is the v35 alias' },
        tokens_out: { type: 'number', minimum: 0, maximum: 10000000, default: 2000, description: 'v37: output tokens per call (default 2000); tokens_out_per_call is the v35 alias' },
        tokens_in_per_call: { type: 'number', minimum: 0, maximum: 10000000, default: 20000, description: 'v35 alias of tokens_in: input tokens per call (default 20000)' },
        tokens_out_per_call: { type: 'number', minimum: 0, maximum: 10000000, default: 2000, description: 'v35 alias of tokens_out: output tokens per call (default 2000)' },
        cache_hit: { type: 'number', minimum: 0, maximum: 1, default: 0, description: 'share of INPUT tokens served from the venue prompt cache, 0..1 (default 0)' },
        days: { type: 'number', minimum: 1, maximum: 365, default: 30, description: 'v37: the horizon in days for total_usd = daily_usd x days (default 30, 1..365); monthly_usd stays 30 days' },
        day: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'a stored UTC day YYYY-MM-DD to pin; default the latest stored day' },
      },
      required: ['model'],
    },
  },
  {
    name: 'price_history',
    description:
      "v38: the price history of one named model, day by day, from the board's stored day snapshots (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read, no snapshot write). model is required (a slug in the stored snapshots; popular basket spellings resolve); days is the window in STORED day snapshots, default 30, CLAMPED to 7..90 (a number outside the range is clamped; a non-number is an error). days: one entry per calendar day in the window, oldest first — {day, stored, read_at, coverage ('full' when the stored day lists the model on all five venues, else 'partial'), listed_venues, venues {venice, openrouter, antseed, deepinfra, surplus: {input, output, kind ('list' for posted-list venues, 'ask' for AntSeed), listed, missing_reason?}}, cheapest_posted_list (Venice, OpenRouter, DeepInfra, Surplus ONLY — AntSeed excluded — the lowest posted-list input price, ties counted, kind 'posted_list'), cheapest_including_asks (all five venues, AntSeed's seller ask included; kind 'ask' when AntSeed wins), missing_reason?}. A day with no stored snapshot in the window is a row with stored:false, every venue null and missing_reason 'no snapshot stored for this UTC day' — never $0; a venue that does not list the model is null with a missing_reason. summary: requested_days, days_clamped, window_days, window_start, window_end, stored_days, gap_days, days_with_data, days_with_posted_list, current_day, current_cheapest_posted_list, current_cheapest_including_asks, venue_days_cheapest_posted_list (how many stored days each posted-list venue was the cheapest), cheapest_posted_list_change_over_window {pct, from_day, to_day, from_venue, to_venue, from_input_usd, to_input_usd, direction, venue_changed, reason?} (pct = newest stored day vs the FIRST stored day of the window, 1 decimal; null with a reason when the first stored day does not list the model on a posted-list venue or the window has fewer than 2 stored days), venue_that_changed_cheapest {day, from_day, from_venue, to_venue, from_venues, to_venues, from_input_usd, to_input_usd, reason?} (the most recent stored day whose cheapest posted-list venue set differs from the previous stored day with posted-list data, walking back from the newest day; day null with a reason when it never changed), spread_now {day, cheapest {venue, label, input_usd}, most_expensive {venue, label, input_usd}, pct, venues_listed, reason?} (most expensive vs cheapest posted-list input price on the newest stored day). Also slug, model {slug, name, key, model_page_url, page_url, api_url}, params (every argument echoed), snapshot {day, read_at, snapshot_url, stored_days_read, stored_days_in_window, window_start, window_end, fresh_read:false}, source, pricing_rule, basis, note. Unknown model is a tool error (404 with known_slugs on the HTTP route), a missing model is a tool error (400), no stored snapshot is an error (503) — never zeros. Same JSON as GET /api/history?model=<slug>&days=<N>.",
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'the model slug to read the history of, e.g. "gemini-4-carbon" (a popular basket spelling such as "gpt-4o-mini" resolves too)' },
        days: { type: 'number', default: 30, description: 'the window in STORED day snapshots (default 30, clamped to 7..90)' },
      },
      required: ['model'],
    },
  },
  {
    name: 'venue_spread',
    description:
      "v40: the venue spread — for each pair of venues, across the models both quote in one STORED day snapshot (the same rows GET /api/prices?snapshot=<day> serves; no fresh upstream read, no snapshot write): which venue costs less model by model, by how much, and how that moved against the previous stored day. Arguments: pair or pairs (e.g. \"venice:openrouter\" or \"venice:openrouter,venice:surplus\"; default every pair of the scope's venues present on the snapshot), basis = input | output | blend (default blend = 3 x input + 1 x output), scope = posted_list (default: Venice, OpenRouter, DeepInfra, Surplus ONLY — AntSeed is one seller's ask, never a posted list price, so its pairs come back in ask_included labelled kind \"ask\") | with_asks (all five, AntSeed pairs labelled ask), snapshot = YYYY-MM-DD or read_at = ISO to pin a stored snapshot (default the latest stored day), min_venues = 1..50 (default 2: the fewest shared models a pair needs to be reported; a pair below it is listed in pairs_skipped with a reason). Per pair (canonical a:b): n_models (models both venues quote), cheaper_a, cheaper_b, ties (exact equal prices on the basis), cheaper_a_pct, cheaper_b_pct, ties_pct, median_gap_pct, mean_gap_pct, top_gaps (up to 5 named models with the largest |gap|: slug, model_url, a_usd_per_1m, b_usd_per_1m, gap_pct, cheaper, cheaper_venue), change_vs_previous_day {previous_day, previous_read_at, overlap_models, models_only_today, models_only_previous, current, previous, delta, reason?} — the both-days rule: only models compared for this pair on BOTH stored days count, so a venue or model recorded on one day only never shows as a change; null with a reason when there is no previous stored day or no overlap, never a fake 0. gap_pct = (b_price - a_price) / a_price * 100 on the chosen basis (positive = b costs more, so a is cheaper). Top level: params, basis {id, label, blend_rule, gap_definition}, scope, pricing_rule, snapshot {day, read_at, snapshot_url}, coverage {snapshot_day, read_at, stored_days, previous_stored_day, priced_rows_in_snapshot, free_rows_excluded, venues {<venue>: {models_in_snapshot, kind}}}, pairs[], pairs_skipped[], ask_included {scope, note, pairs[], pairs_skipped[], reason?}, headline_pair, headline (<280 chars, voice-safe), reason, source, note. A missing price is null, never $0; a bad argument, a day not stored or no stored snapshot is an honest tool error (400/404/503 on the HTTP route) — never zeros. Same JSON as GET /api/spread.",
    inputSchema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'one venue pair to compare, e.g. "venice:openrouter" (venues: venice, openrouter, deepinfra, surplus, antseed)' },
        pairs: { type: 'string', description: 'a comma list of venue pairs, e.g. "venice:openrouter,venice:surplus" (default every pair present on the snapshot; at most 10)' },
        basis: { type: 'string', enum: ['input', 'output', 'blend'], default: 'blend', description: 'which price to compare: input, output, or blend = 3 x input + 1 x output (default)' },
        scope: { type: 'string', enum: ['posted_list', 'with_asks'], default: 'posted_list', description: 'posted_list (default): posted list prices only, AntSeed in ask_included; with_asks: all five venues, AntSeed pairs labelled ask' },
        snapshot: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'a stored UTC day YYYY-MM-DD to pin; default the latest stored day' },
        read_at: { type: 'string', description: 'pin the stored snapshot by its ISO read time instead of its day' },
        min_venues: { type: 'number', minimum: 1, maximum: 50, default: 2, description: 'the fewest shared models a venue pair needs to be reported (default 2)' },
      },
    },
  },
  {
    name: 'cleared_volume',
    description:
      'v46: what buyers actually SETTLED on AntSeed, next to the asks — an ask is a listing, not a sale. Two reads from antseedstats.com (CC BY 4.0): the network totals from /api/v1/network/summary and per-model cleared volume in the 24h rolling window from /api/v1/models?sort=revenue&period=24h&limit=200. Returns ok, error, period ("24h"), asks {listings, models_listed, sellers} (the board\'s AntSeed prices read: trusted live listings, distinct models, sellers), cleared {settled_24h_usd, settled_7d_usd, settled_30d_usd, settles_24h, buyers_24h, sellers_24h, models_paid_24h, models_paid_share_pct (models_paid_24h / models_listed x 100, 1 dp), week_over_week_pct}, and models: the top-n models by cleared settled USD in the 24h window (or the one model asked for by slug), each {model (AntSeed model id), display, slug (the board\'s model slug when it matches one, else null), sellers, ask {input_usd_per_m, output_usd_per_m} (the model\'s MINIMUM ask), cleared_24h {settled_usd, tokens, buyers}}. v46.3 PER-SELLER TABLE: also returns sellers (top AntSeed sellers by cleared 24h USDC, from antseedstats.com/api/v1/sellers, chain-indexed), each {name, address, ask {input_usd_per_m, output_usd_per_m, blend_usd_per_m, model, model_display, listings} (that seller\'s cheapest paid ask beside the cleared figure), cleared_usdc_24h, cleared_usdc_7d, cleared_usdc_all_time, settles, requests, reputation, organic}, with sellers_ok, sellers_error, sellers_read_at, sellers_source {url, license "CC BY 4.0, antseedstats.com", figures, as_of_block, as_of_ts, indexer_lag_blocks, generated_at}, sellers_source_line and sellers_note. Cleared = on-chain settled USDC indexed by antseedstats.com for that seller wallet (it includes any USDC settled to that wallet through AntSeed), never a claim and never 0 on failure (nulls + ok:false). Lower bound: per-model usage comes ONLY from settlements whose buyers share the per-model split on-chain (opt-in), so per-model cleared volume is a lower bound on real usage, and the models table counts organic providers only; the network totals come from /api/v1/network/summary. Argument n = top models to return (integer 1..25, default 10); argument slug = one board slug or AntSeed model id to look up (a slug with no cleared figure is a tool error). A failed upstream read is ok:false with an error and nulls, never 0; a bad n is a tool error. Same JSON as GET /api/cleared plus the per-seller table.',
    inputSchema: {
      type: 'object',
      properties: {
        n: { type: 'number', minimum: 1, maximum: 25, default: 10, description: 'how many top models by cleared settled USD in the 24h window to return (1..25, default 10)' },
        slug: { type: 'string', description: 'one model to look up: a board slug (e.g. "gpt-62-sol") or an AntSeed model id (e.g. "openai-gpt-62-sol")' },
      },
    },
  },
  {
    name: 'premium_streak',
    description:
      'v52/v55: the premium streak — how many consecutive STORED days a posted-list venue has priced ABOVE the cheapest posted list price, model by model, from the board\'s stored daily snapshots (no fresh upstream read). Posted-list venues ONLY: Venice (snapshot key v), OpenRouter (o), DeepInfra (d) and Surplus\'s reference list price (p); excluded: Surplus live spot asks (x), AntSeed seller asks (a) and free rows (f = 1). Blend = 0.75 x input + 0.25 x output (USD per 1M tokens, unrounded stored prices); a stored day is "above" for the venue when venue_blended > cheapest_blended x 1.001 (0.1% tolerance); a stored day where the venue is not priced, or where it is the cheapest (within tolerance), ends the streak; a calendar day with no stored snapshot is never invented and never breaks a streak. v55: carried (stale) venue reads inside the streak — window.venue_days gives each stored day in the window its venue read metadata {day, read_at, read_date, fresh, stale, carried, carried_from_day, last_fresh_day, read_source}; a carried price still counts as that stored day\x27s price, so a stale read does not reset the streak; each row adds streak_days_fresh (consecutive stored days above the cheapest on FRESH reads only), carried_days_in_streak, unrecorded_days_in_streak (fresh null, never assumed fresh) and streak_basis (fresh | includes_carried | includes_unrecorded | unknown); summary adds venue_carried_days_in_window, venue_stale_days_in_window, venue_unrecorded_days_in_window, rows_with_carried_in_streak; payload adds stale_note. Returns version, generated_at, venue, venue_label, days, window {from_day, to_day, stored_days, days, venue_days}, summary {models_compared_latest_day, venue_cheapest_count, venue_above_cheapest_count, venue_above_cheapest_share, venue_above_cheapest_share_pct, venue_not_priced_count, longest_streak {slug, name, streak_days, streak_start_day}, streaks_ge_2, streaks_ge_3, latest_day, venue_carried_days_in_window, venue_stale_days_in_window, venue_unrecorded_days_in_window, rows_with_carried_in_streak}, rows sorted streak desc then latest_premium_pct desc: each {slug, name, streak_days, streak_start_day, latest_premium_pct (venue vs cheapest, 1 dp), cheapest_venue_latest, venue_latest {input, output, blend}, cheapest_latest {venue, input, output, blend}, days_priced_in_window, above_cheapest_latest, is_cheapest_latest, streak_days_fresh, carried_days_in_streak, unrecorded_days_in_streak, streak_basis}, rows_total, rows_returned, blend_weights, blend_note, excluded_note, above_rule, stale_note, pricing_rule, snapshot, read_at, source, api_url, page_url, note. Rows are the models priced on a posted-list venue on the latest stored day (?n= default 50, max 200). A missing price is null, never 0. Arguments: venue = venice (default) | openrouter | deepinfra | surplus (any other venue is a tool error); days = stored days in the window (default 14, clamped 2..90); n = rows to return (default 50, clamped 1..200). Same JSON as GET /api/premium.',
    inputSchema: {
      type: 'object',
      properties: {
        venue: { type: 'string', enum: ['venice', 'openrouter', 'deepinfra', 'surplus'], default: 'venice', description: 'the posted-list venue whose streak to count (default venice); AntSeed seller asks and Surplus live spot asks are never compared' },
        days: { type: 'number', minimum: 2, maximum: 90, default: 14, description: 'how many stored day snapshots the window spans (2..90, default 14; clamped)' },
        n: { type: 'number', minimum: 1, maximum: 200, default: 50, description: 'how many rows to return, sorted by streak desc then latest premium % desc (1..200, default 50; clamped)' },
      },
    },
  },
];

export const MCP_TOOL_NAMES = MCP_TOOLS.map((t) => t.name);

/** The protocol version to answer with: the client's if this server speaks it, else the latest. */
export function negotiateProtocol(clientVersion) {
  const v = typeof clientVersion === 'string' ? clientVersion.trim() : '';
  return MCP_PROTOCOL_VERSIONS.includes(v) ? v : MCP_PROTOCOL_VERSION;
}

export const jsonRpcResult = (id, result) => ({ jsonrpc: '2.0', id: id ?? null, result });

export function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

/** A tools/call success result: one text content block holding the JSON payload. */
export const toolContent = (payload) => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }],
});

/** A tools/call failure result (bad tool name, bad args, unknown model): isError:true + an honest
 *  message in the same text block shape, never a zero. */
export function toolError(message, extra = null) {
  const payload = { error: String(message ?? 'tool failed'), ...(extra && typeof extra === 'object' ? extra : {}) };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }],
    isError: true,
  };
}

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// ── v14: attribution helpers — what a POST /mcp body actually asked for ──
// The request count (path_group 'mcp') says a client POSTed; these say WHAT it asked: which tool
// (tools/call), which JSON-RPC method, and which client named itself in initialize. Every helper is
// pure and swallows every error: a malformed body has no names, and attribution can never change a
// response or a status code.

/** Every tools/call in a JSON-RPC body (one message or a batch array) -> the tool name, or
 *  'invalid' when the name is missing, not a string, or not one of the board's tools. */
export function mcpCallNames(rawBody) {
  const out = [];
  try {
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const m of list) {
      // only a well-formed JSON-RPC 2.0 tools/call can reach a tool runner; anything else is not
      // counted as a tool call (the request itself is still counted as /mcp)
      if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || m.method !== 'tools/call') continue;
      const p = m.params;
      const name = p && typeof p === 'object' && !Array.isArray(p) && typeof p.name === 'string' ? p.name.trim() : '';
      out.push(MCP_TOOL_NAMES.includes(name) ? name : 'invalid');
    }
  } catch { /* malformed body: no tool names (the request is still counted as /mcp) */ }
  return out;
}

/** The JSON-RPC methods a body names -> { method: count }. Only the five methods this server speaks
 *  keep their name; anything else (a probe, resources/list, a non-string method) is 'other', so a
 *  scanner cannot grow a row per guessed method. */
export const MCP_KNOWN_METHODS = ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'];
export function mcpMethodCounts(rawBody) {
  const out = {};
  try {
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const raw = typeof m.method === 'string' ? m.method.trim() : '';
      const key = MCP_KNOWN_METHODS.includes(raw) ? raw : 'other';
      out[key] = (out[key] ?? 0) + 1;
    }
  } catch { /* malformed body */ }
  return out;
}

// ── v19: MCP sessions — the session id is what joins an initialize's clientInfo.name to the
// tools/call messages that follow it. Without it the log could say which client connected and
// which tools were called, but never which client called which tool.
export const MCP_SESSION_HEADER = 'Mcp-Session-Id';
const MCP_SESSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** A session id the board is willing to echo or store: [A-Za-z0-9._-], 1..64 characters, else ''.
 *  Anything else (empty, over-long, spaces, punctuation) is ignored — never echoed, never stored. */
export function mcpSessionLabel(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return MCP_SESSION_PATTERN.test(s) ? s : '';
}

/** Issue a fresh session id: 's' + 32 hex characters (128 random bits). It is a label the client
 *  echoes back on its later requests, not a secret: it grants nothing and reads nothing. */
export function mcpIssueSessionId() {
  const bytes = new Uint8Array(16);
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `s${hex}`;
}

/** Does this JSON-RPC body (one message or a batch array) carry an initialize message? The board
 *  issues (or accepts) an Mcp-Session-Id on exactly those requests. */
export function mcpHasInitialize(rawBody) {
  try {
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const m of list) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
      if (m.jsonrpc === '2.0' && m.method === 'initialize') return true;
    }
  } catch { /* malformed body: no initialize */ }
  return false;
}

/** Labels the board keeps for itself, so a client that names itself one of these can never be
 *  mistaken for that bucket. 'unattributed' is the reserved label for a tools/call whose session
 *  was unknown (v19): a client naming itself "Unattributed" must not be counted as sessionless. */
export const MCP_RESERVED_CLIENT_LABELS = ['unattributed'];

/** Make a stored or reduced client label safe to use as a by_client key: a reserved label gets a
 *  '-named' suffix, so 'unattributed' in /api/usage always means "no known session". */
export function mcpSafeClientLabel(label) {
  const s = typeof label === 'string' ? label.trim() : '';
  if (!s) return '';
  const safe = s.slice(0, 40);
  return MCP_RESERVED_CLIENT_LABELS.includes(safe) ? `${safe}-named`.slice(0, 40) : safe;
}

/** The client's self-declared name from an initialize request (params.clientInfo.name), reduced to
 *  a short safe label ('claude-ai', 'mcp-remote', 'cursor') or '' when absent — so /api/usage can
 *  say which clients reached the endpoint. Lowercased, [a-z0-9._-] only, at most 40 characters.
 *  A name that reduces to a reserved label gets a '-named' suffix, so the unattributed bucket can
 *  only ever hold calls with no known session. */
export function mcpClientName(rawBody) {
  try {
    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const m of list) {
      if (!m || typeof m !== 'object' || m.method !== 'initialize') continue;
      const n = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? m.params.clientInfo?.name : '';
      const s = typeof n === 'string' ? n.trim().toLowerCase() : '';
      if (!s) continue;
      let safe = s.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      if (MCP_RESERVED_CLIENT_LABELS.includes(safe)) safe = `${safe}-named`.slice(0, 40);
      if (safe) return safe;
    }
  } catch { /* malformed body */ }
  return '';
}

/** Handle ONE JSON-RPC message. Returns { notification: true } for a notification (HTTP 202, no
 *  body) or { response } for a JSON-RPC response object. `ctx.callTool(name, args)` returns an MCP
 *  tool result ({ content, isError? }); ctx.protocolVersion is used by initialize only. */
export async function mcpHandleMessage(msg, ctx = {}) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return { response: jsonRpcError(null, RPC_INVALID_REQUEST, 'Invalid Request: a JSON-RPC 2.0 object is required') };
  }
  const hasId = hasOwn(msg, 'id') && msg.id !== null && msg.id !== undefined;
  const id = hasId ? msg.id : null;
  if (hasId && typeof msg.id !== 'string' && typeof msg.id !== 'number') {
    return { response: jsonRpcError(null, RPC_INVALID_REQUEST, 'Invalid Request: id must be a string or a number') };
  }
  // a JSON-RPC response sent by the client (a result or error, no method): accepted and ignored
  if (typeof msg.method !== 'string') {
    if (hasOwn(msg, 'result') || hasOwn(msg, 'error')) return { notification: true, accepted: true };
    return { response: jsonRpcError(id, RPC_INVALID_REQUEST, 'Invalid Request: method must be a string') };
  }
  if (msg.jsonrpc !== '2.0') {
    return { response: jsonRpcError(id, RPC_INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"') };
  }
  const method = msg.method;
  // every notification (no id, or a notifications/* method) is accepted with 202 and no body
  if (method.startsWith('notifications/')) return { notification: true, accepted: true };
  if (!hasId) return { notification: true, accepted: true };
  const params = msg.params;

  if (method === 'initialize') {
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: initialize params must be an object') };
    }
    const result = {
      protocolVersion: negotiateProtocol(params?.protocolVersion ?? ctx.protocolVersion),
      serverInfo: MCP_SERVER_INFO,
      capabilities: { tools: {} },
      instructions: MCP_INSTRUCTIONS,
    };
    return { response: jsonRpcResult(id, result) };
  }
  if (method === 'ping') return { response: jsonRpcResult(id, {}) };
  if (method === 'tools/list') {
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/list takes an object (or nothing)') };
    }
    return { response: jsonRpcResult(id, { tools: MCP_TOOLS }) };
  }
  if (method === 'tools/call') {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/call needs { name, arguments }') };
    }
    if (typeof params.name !== 'string' || !params.name.trim()) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/call needs a tool name') };
    }
    const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
    if (typeof args !== 'object' || Array.isArray(args)) {
      return { response: jsonRpcError(id, RPC_INVALID_PARAMS, 'Invalid params: tools/call arguments must be an object') };
    }
    if (typeof ctx.callTool !== 'function') {
      return { response: jsonRpcError(id, RPC_INTERNAL_ERROR, 'Internal error: no tool runner') };
    }
    try {
      const result = await ctx.callTool(params.name.trim(), args);
      if (result && Array.isArray(result.content)) return { response: jsonRpcResult(id, result) };
      return { response: jsonRpcResult(id, toolContent(result ?? null)) };
    } catch (e) {
      if (e && e.rpcCode) return { response: jsonRpcError(id, e.rpcCode, String(e.message ?? e)) };
      return { response: jsonRpcResult(id, toolError(String(e?.message ?? e))) };
    }
  }
  return { response: jsonRpcError(id, RPC_METHOD_NOT_FOUND, `Method not found: ${method}`, { supported: ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'] }) };
}

/** Handle a whole POST body (one message or a batch array). Returns { status, body } where body is
 *  a JSON-RPC response object/array, or null for a notification-only request (202, no body). */
export async function mcpHandleBody(rawBody, ctx = {}) {
  let parsed;
  try {
    parsed = JSON.parse(typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody));
  } catch {
    return { status: 400, body: jsonRpcError(null, RPC_PARSE_ERROR, 'Parse error: the body is not valid JSON') };
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { status: 400, body: jsonRpcError(null, RPC_INVALID_REQUEST, 'Invalid Request: empty batch') };
    }
    const out = [];
    for (const m of parsed) {
      const r = await mcpHandleMessage(m, ctx);
      if (r && r.response) out.push(r.response);
    }
    if (!out.length) return { status: 202, body: null };
    return { status: 200, body: out };
  }
  const r = await mcpHandleMessage(parsed, ctx);
  if (r.notification) return { status: 202, body: null };
  const code = r.response?.error?.code;
  // a parse-level / malformed-object error is an HTTP 400 with the JSON-RPC error body
  const status = code === RPC_PARSE_ERROR || code === RPC_INVALID_REQUEST ? 400 : 200;
  return { status, body: r.response };
}

/** GET /mcp as JSON: what the endpoint is, how to call it and every tool. */
export function mcpDescription(origin = '') {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const endpoint = mcpEndpointUrl(origin);
  return {
    name: MCP_SERVER_INFO.name,
    description: 'Inference price board MCP endpoint: live AI inference prices per 1M tokens across Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, the daily price index, the day\'s price changes, and DIEM supply/staked counts. No key.',
    endpoint,
    transport: 'Streamable HTTP, JSON responses only (no SSE): POST one JSON-RPC 2.0 message or a batch array to this URL; GET returns this description',
    protocolVersion: MCP_PROTOCOL_VERSION,
    protocol_versions_supported: MCP_PROTOCOL_VERSIONS,
    methods: ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call'],
    // v19: the optional session header — send it back on every later request and each tools/call
    // is attributed to the client the initialize named (no session: 'unattributed', never guessed)
    session: {
      header: MCP_SESSION_HEADER,
      issued_on: 'initialize',
      note: 'An initialize answers with an Mcp-Session-Id header (a fresh id, or the one you sent back) and remembers its params.clientInfo.name for that session. Send the header back on every later request and each tools/call is attributed to that client in /api/usage (mcp_tool_calls.by_client). v22: with the session header the server can also tell a conversation from a list — a session is dependent in mcp_tool_calls.sessions when one of its tools/call messages passed an argument (a model slug, source name, venue or model id) that had appeared in the result of an earlier tools/call in the same session, otherwise independent (a list or a probe); a session with no such data is unknown, never independent. Optional: a request without it still works, and is recorded as unattributed — as is an id the board never issued (it is not a session). v47 scope of the counts in /api/usage: mcp_tool_calls.total, .tools and .tools_total cover the whole 14-day window, while mcp_tool_calls.today (total, by_tool) and the day rows days[].mcp_tool_calls are one UTC day.',
    },
    tools: MCP_TOOLS,
    tool_names: MCP_TOOL_NAMES,
    http: {
      post: 'JSON-RPC 2.0 request(s); a request returns one JSON object (a batch returns an array in order); a notification (e.g. notifications/initialized) returns HTTP 202 with no body',
      get: 'this description (JSON; HTML when Accept includes text/html)',
      cors: '*',
      errors: {
        '-32700': 'parse error (HTTP 400)',
        '-32600': 'invalid request (HTTP 400)',
        '-32601': 'unknown method',
        '-32602': 'bad params (e.g. tools/call with no tool name)',
        '-32603': 'internal error',
      },
      tool_errors: 'a bad tool name, bad args or an unknown model is a tools/call result with isError:true and an honest message, never a zero',
    },
    examples: {
      initialize: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'your-agent', version: '1.0.0' } } },
      initialized: { jsonrpc: '2.0', method: 'notifications/initialized' },
      tools_list: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      tools_call: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_model_price', arguments: { model: 'gemini-4-carbon' } } },
      curl: `curl -s -X POST ${endpoint} -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cheapest_models","arguments":{"n":5}}}'`,
    },
    board: `${base}/`,
    llms_txt: `${base}/llms.txt`,
    registry: {
      listed_in: 'Official MCP Registry (registry.modelcontextprotocol.io), domain-verified over HTTP with Ed25519',
      name: 'dev.workers.automato.app-runway/price-board',
      namespace: 'dev.workers.automato.app-runway',
      entries: [
        { entry: 'price-board', name: 'dev.workers.automato.app-runway/price-board', title: 'Inference Price Board' },
        { entry: 'inference-prices', name: 'dev.workers.automato.app-runway/inference-prices', title: 'Inference Prices' },
        { entry: 'venice-prices', name: 'dev.workers.automato.app-runway/venice-prices', title: 'Venice Inference Prices' },
        { entry: 'antseed-prices', name: 'dev.workers.automato.app-runway/antseed-prices', title: 'AntSeed Seller Prices' },
        { entry: 'llm-prices', name: 'dev.workers.automato.app-runway/llm-prices', title: 'LLM Inference Prices' },
      ],
      publish_entry: `${base}/api/registry/publish`,
      auth_marker: `${base}/.well-known/mcp-registry-auth`,
      status: `${base}/api/registry/status`,
      manifest_version: BOARD_VERSION,
    },
    units: 'every price is USD per 1M tokens; blended = 0.75 x input + 0.25 x output; a failed read is null (unavailable), never 0',
    no_key: true,
    guard: 'v50: GET /api/finding and GET /api/daily-brief bound every D1 read at 4000 ms and never hang or 500. A hung read or a thrown error answers HTTP 200 {ok:false, unavailable:true, error:<short class: timeout | d1_read_failed | upstream_failed | bad_payload | unavailable>, read_at:null, source, day, baseline_day} — never raw upstream text — or the last healthy payload cached in D1 with stale:true and its original read_at. Their healthy payloads are unchanged. v51: /api/finding adds rows_compared (coverage.models.rows_both_days, the both-days priced-model intersection) beside every change count (change.rows_compared, change_counts, power_of_10_guard.rows_compared, runners[].rows_compared, per venue rows_changed of rows_compared) and coverage.sole_source (per venue, the models priced ONLY on that venue today, with slugs and venue labels, labelled exposure if that venue went unavailable) — additive fields only.',
    note: 'Read-only. Nothing here is investment advice; DIEM is counts only, never a price.',
  };
}

/** v14: the server card served at GET /.well-known/mcp.json (and the alias
 *  /.well-known/mcp/server-card.json): a machine-readable description of this remote MCP server
 *  for directories and registry crawlers — name, description, url, transport, the tool list, and
 *  the fact that it needs no auth. Read-only and keyless: no secrets, nothing per-visitor. */
export function mcpServerCard(origin = '') {
  const base = String(origin ?? '').replace(/\/+$/, '');
  const endpoint = mcpEndpointUrl(origin);
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/server-card.schema.json',
    schema_version: '1.0',
    name: MCP_SERVER_INFO.name,
    title: 'Inference price board',
    version: MCP_SERVER_INFO.version,
    description: 'Live AI inference prices in USD per 1M tokens for the same model on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, the daily cross-venue price index and its history, the day\'s price changes, and DIEM supply/staked counts. Read-only, keyless, free.',
    url: endpoint,
    endpoint,
    homepage: `${base}/`,
    transport: 'streamable-http',
    protocolVersion: MCP_PROTOCOL_VERSION,
    protocol_versions_supported: MCP_PROTOCOL_VERSIONS,
    auth: { type: 'none', required: false },
    authentication: 'none',
    read_only: true,
    tools: MCP_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    capabilities: { tools: {} },
    install: `${base}/mcp`,
    docs: `${base}/llms.txt`,
    source: 'https://github.com/automato-live/price-board',
    license: 'MIT',
    units: 'USD per 1M tokens; blended = 0.75 x input + 0.25 x output; a failed read is null (unavailable), never 0',
    note: 'Read-only. Nothing here is investment advice; DIEM is counts only, never a price.',
  };
}

/** v14: repo-level manifest in the official MCP registry schema (server.json), so the repo can be
 *  published to registry.modelcontextprotocol.io later. `name` is the reverse-DNS style id the
 *  registry expects for a GitHub repo, `remotes` is the hosted streamable-HTTP endpoint (no auth,
 *  no package to install). */
export function mcpServerManifest(origin = 'https://app-runway.automato.workers.dev') {
  const base = String(origin ?? '').replace(/\/+$/, '');
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-10-17/server.schema.json',
    name: 'io.github.automato-live/price-board',
    description: 'Live AI inference prices per 1M tokens for the same model on Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence, plus the daily price index, the day\'s price changes and DIEM supply/staked counts. Read-only, keyless, free.',
    version: MCP_SERVER_INFO.version,
    websiteUrl: `${base}/`,
    repository: { url: 'https://github.com/automato-live/price-board', source: 'github' },
    remotes: [
      {
        type: 'streamable-http',
        url: mcpEndpointUrl(origin),
      },
    ],
  };
}

/** v29: the MCP v1 server card served at GET /mcp/server-card, per
 *  https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json — the card the
 *  AI Catalog entry (/.well-known/ai-catalog.json) points at. Its `remotes` come from the same
 *  mcpEndpointUrl() and MCP_PROTOCOL_VERSIONS constants as /.well-known/mcp.json, so the two
 *  documents cannot drift. `version` is the board version. */
export function mcpServerCardV1(origin = '') {
  const base = catalogBase(origin);
  return {
    $schema: MCP_SERVER_CARD_V1_SCHEMA,
    name: MCP_CARD_NAME,
    title: BOARD_DISPLAY_NAME,
    description: BOARD_CATALOG_DESCRIPTION,
    version: BOARD_VERSION,
    websiteUrl: `${base}/`,
    remotes: [
      {
        type: 'streamable-http',
        url: mcpEndpointUrl(base),
        supportedProtocolVersions: [...MCP_PROTOCOL_VERSIONS],
      },
    ],
  };
}

/** v43: the PulseMCP-style MCP Server Card served at GET /.well-known/mcp-server-card.json
 *  (see https://www.pulsemcp.com/mcp/server-card): the v1 server-card schema fields plus a
 *  `_meta["com.pulsemcp/remotes"]` block that tells PulseMCP's directory the remote is open and
 *  free. `version` is the card format's own version ("1.0.0"), not the board version — the board
 *  version stays in /\.well-known/mcp.json and /mcp/server-card. Its remote URL and protocol
 *  versions come from the same mcpEndpointUrl() / MCP_PROTOCOL_VERSIONS constants as every card. */
export function mcpServerCardWellKnown(origin = '') {
  const base = catalogBase(origin);
  const url = mcpEndpointUrl(base);
  return {
    $schema: MCP_SERVER_CARD_V1_SCHEMA,
    name: MCP_DIRECTORY_CARD_NAME,
    title: BOARD_DISPLAY_NAME,
    description: BOARD_DISCOVERY_DESCRIPTION,
    version: MCP_DIRECTORY_CARD_VERSION,
    websiteUrl: `${base}/`,
    repository: { url: 'https://github.com/automato-live/price-board', source: 'github' },
    remotes: [
      {
        type: 'streamable-http',
        url,
        supportedProtocolVersions: [...MCP_PROTOCOL_VERSIONS],
      },
    ],
    _meta: {
      [PULSEMCP_META_KEY]: [{ url, authentication: 'open', cost: 'free' }],
    },
  };
}

/** v43: the AI Catalog served at GET /.well-known/ai-catalog.json (ARD specVersion 1.0): a host
 *  block plus one entry per discovery document — here the board's MCP server, whose entry points
 *  at /.well-known/mcp-server-card.json (type application/mcp-server-card+json). */
export function aiCatalog(origin = '') {
  const base = catalogBase(origin);
  // the entry identifier is a stable URN: it names the canonical board host, never a request
  // origin, so a directory that dedupes on `identifier` sees one server whichever host answered
  const host = BOARD_CANONICAL_ORIGIN.replace(/^https?:\/\//i, '');
  return {
    specVersion: AI_CATALOG_SPEC_VERSION,
    host: {
      identifier: base,
      displayName: BOARD_DISPLAY_NAME,
      documentationUrl: `${base}/llms.txt`,
    },
    entries: [
      {
        url: `${base}${AI_CATALOG_ENTRY_PATH}`,
        type: AI_CATALOG_ENTRY_TYPE,
        identifier: `urn:air:${host}:mcp:${AI_CATALOG_ENTRY_ID}`,
        displayName: BOARD_DISPLAY_NAME,
        description: BOARD_DISCOVERY_DESCRIPTION,
      },
    ],
  };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** v14: a small, honest excerpt of one tool's result for the install page — the fields a developer
 *  needs to see the shape, never the whole payload (price_index carries 60 days of history). A tool
 *  error payload (isError:true, { error, ... }) is kept whole: it IS the shape of an error. */
export function exampleExcerpt(tool, payload) {
  if (!payload || typeof payload !== 'object') return payload ?? null;
  if (payload.error) return payload;
  const p = payload;
  if (tool === 'get_model_price') {
    const m = p.model ?? {};
    return {
      fetched_at: p.fetched_at ?? null,
      found: p.found === true,
      blend_basis: p.blend_basis ?? null,
      answer: p.answer ?? null,
      model: {
        slug: m.slug ?? null, name: m.name ?? null, matched: m.matched === true,
        venice: m.venice ?? null, openrouter: m.openrouter ?? null, antseed: m.antseed ?? null, deepinfra: m.deepinfra ?? null,
        cheapest: m.cheapest ?? null, cheapest_including_spot: m.cheapest_including_spot ?? null,
        priciest: m.priciest ?? null, gap_pct: m.gap_pct ?? null,
      },
      freshness: p.freshness ? {
        matched_at: p.freshness.matched_at ?? null,
        oldest_source: p.freshness.oldest_source ?? null,
        oldest_source_age_at_match: p.freshness.oldest_source_age_at_match ?? null,
        matched_all_fresh: p.freshness.matched_all_fresh === true,
      } : null,
    };
  }
  if (tool === 'cheapest_models') {
    return {
      fetched_at: p.fetched_at ?? null,
      blend_basis: p.blend_basis ?? null,
      rank_key: p.rank_key ?? null,
      n: p.n ?? null,
      returned: p.returned ?? (p.models ?? []).length,
      total_matching: p.total_matching ?? null,
      models: (p.models ?? []).map((m) => ({
        rank: m.rank ?? null, slug: m.slug ?? null, name: m.name ?? null,
        source: m.source ?? null, input: m.input ?? null, output: m.output ?? null,
        blend: m.blend ?? null, spot: m.spot === true,
        antseed_offer: m.antseed_offer ?? null,
        spot_ask: m.spot_ask ?? null,
      })),
    };
  }
  if (tool === 'price_changes') {
    const bySource = {};
    for (const [k, v] of Object.entries(p.by_source ?? {})) {
      bySource[k] = { changes: v?.changes ?? null, compared: v?.compared === true, unavailable: v?.unavailable ?? null };
    }
    return {
      fetched_at: p.fetched_at ?? null,
      day: p.day ?? null,
      against_day: p.against_day ?? null,
      compared: p.compared === true,
      changes_count: p.changes_count ?? null,
      counts: p.counts ?? null,
      changes: (p.changes ?? []).slice(0, 2),
      by_source: bySource,
      added: (p.added ?? []).slice(0, 4),
      // v20: last-changed per (model, source) row (flat rows print unchanged since <day>)
      last_changed: p.last_changed ? {
        day: p.last_changed.day ?? null,
        rule: p.last_changed.rule ?? null,
        counts: p.last_changed.counts ?? null,
        rows_total: p.last_changed.rows_total ?? null,
        rows_truncated: p.last_changed.rows_truncated === true,
        rows: (p.last_changed.rows ?? []).slice(0, 3),
      } : null,
      stored_days: (p.stored_days ?? []).slice(-4),
    };
  }
  if (tool === 'price_index') {
    const t = p.today ?? null;
    const pick = (r) => (r ? {
      day: r.day ?? null, median_gap_pct: r.median_gap_pct ?? null, avg_gap_pct: r.avg_gap_pct ?? null,
      matched: r.matched ?? null, matched_all_fresh: r.matched_all_fresh ?? null,
      free_rows: r.free_rows ?? null, source_wins: r.source_wins ?? null,
      cheapest_blend_usd: r.cheapest_blend_usd ?? null, median_cheapest_usd: r.median_cheapest_usd ?? null,
      diem_staked: r.diem_staked ?? null, spot_ok: r.spot_ok ?? null, partial: r.partial === true,
    } : null);
    return {
      fetched_at: p.fetched_at ?? null,
      day: p.day ?? null,
      today: pick(t),
      yesterday: pick(p.yesterday ?? null),
      delta: p.delta ?? null,
      days: p.days ?? null,
      from_day: p.from_day ?? null,
      to_day: p.to_day ?? null,
      gap_source: p.gap_source ?? null,
      spot_ok: p.spot_ok === true,
    };
  }
  if (tool === 'diem') {
    const tr = p.trend ?? {};
    return {
      fetched_at: p.fetched_at ?? null,
      unavailable: p.unavailable === true,
      supply: p.supply ?? null,
      staked: p.staked ?? null,
      share_pct: p.share_pct ?? null,
      stale: p.stale === true,
      read_at: p.read_at ?? null,
      rpc: p.rpc ?? null,
      trend: { days: (tr.days ?? []).length, from_day: tr.from_day ?? null, to_day: tr.to_day ?? null, staked_delta: tr.staked_delta ?? null },
    };
  }
  if (tool === 'venue_leaderboard') {
    const v = (x) => ({
      venue: x.venue ?? null,
      rank: x.rank ?? null,
      models_listed: x.models_listed ?? null,
      cheapest_count: x.cheapest_count ?? null,
      share_cheapest_pct: x.share_cheapest_pct ?? null,
      median_premium_over_cheapest_pct: x.median_premium_over_cheapest_pct ?? null,
      over_2x_count: x.over_2x_count ?? null,
      where_it_wins: (x.where_it_wins ?? []).slice(0, 2),
    });
    const basisExcerpt = (b) => (b ? { models_compared: b.models_compared ?? null, venues: (b.venues ?? []).slice(0, 2).map(v) } : null);
    const tableExcerpt = (t) => (t ? {
      table: t.table ?? null,
      venues_included: t.venues_included ?? null,
      venues_excluded: t.venues_excluded ?? null,
      min_venues: t.min_venues ?? null,
      available: t.available !== false,
      models_compared: t.models_compared ?? null,
      venues: (t.venues ?? []).slice(0, 2).map(v),
    } : null);
    return {
      generated_at: p.generated_at ?? null,
      read_at: p.read_at ?? null,
      snapshot_day: p.snapshot_day ?? null,
      min_venues: p.min_venues ?? null,
      basis: p.basis ?? null,
      models_compared: p.models_compared ?? null,
      venues: (p.venues ?? []).slice(0, 2).map(v),
      bases: p.bases ? { input: basisExcerpt(p.bases.input), output: basisExcerpt(p.bases.output) } : null,
      snapshot: p.snapshot ?? null,
      tables: p.tables ? { all_venues: tableExcerpt(p.tables.all_venues), posted_list_only: tableExcerpt(p.tables.posted_list_only) } : null,
    };
  }
  if (tool === 'inference_index') {
    const v = (x) => ({
      venue: x.venue ?? null,
      models_covered: x.models_covered ?? null,
      coverage_pct: x.coverage_pct ?? null,
      input_sum_usd: x.input_sum_usd ?? null,
      output_sum_usd: x.output_sum_usd ?? null,
      mean_input_usd: x.mean_input_usd ?? null,
      mean_output_usd: x.mean_output_usd ?? null,
    });
    const chg = (c) => (c ? {
      against_day: c.against_day ?? null, days_back: c.days_back ?? null, models_priced: c.models_priced ?? null,
      input: c.input ?? null, output: c.output ?? null,
    } : null);
    const h = p.history ?? [];
    return {
      generated_at: p.generated_at ?? null,
      read_at: p.read_at ?? null,
      snapshot_day: p.snapshot_day ?? null,
      basket: p.basket ?? null,
      min_venues: p.min_venues ?? null,
      basket_size: p.basket_size ?? null,
      basket_models: (p.basket_models ?? []).slice(0, 3),
      headline: p.headline ?? null,
      venues: (p.venues ?? []).slice(0, 2).map(v),
      change_1d: chg(p.change_1d),
      change_1d_reason: p.change_1d_reason ?? null,
      change_since_first: chg(p.change_since_first),
      change_since_first_reason: p.change_since_first_reason ?? null,
      history: h.slice(-3).map((d) => ({ day: d.day ?? null, models_priced: d.models_priced ?? null, headline: d.headline ?? null })),
      days: p.days ?? null,
    };
  }
  if (tool === 'daily_finding') {
    const c = p.cheapest ?? null;
    const ch = p.change ?? {};
    return {
      generated_at: p.generated_at ?? null,
      day: p.day ?? null,
      read_at: p.read_at ?? null,
      snapshot_url: p.snapshot_url ?? null,
      pinned: p.pinned === true,
      model: p.model ?? null,
      venues: (p.venues ?? []).map((v) => ({ venue: v.venue, label: v.label, listed: v.listed === true, input_usd: v.input_usd ?? null, output_usd: v.output_usd ?? null, ...(v.note ? { note: v.note } : {}) })),
      cheapest: c,
      next_cheapest: p.next_cheapest ?? null,
      priciest: p.priciest ?? null,
      spread_pct: p.spread_pct ?? null,
      spread_max_pct: p.spread_max_pct ?? null,
      change: {
        vs_day: ch.vs_day ?? null,
        cheapest_venue_changed: ch.cheapest_venue_changed ?? null,
        previous_cheapest: ch.previous_cheapest ?? null,
        moves: ch.moves ?? [],
        venues_added: ch.venues_added ?? [],
        venues_removed: ch.venues_removed ?? [],
        ...(ch.reason ? { reason: ch.reason } : {}),
      },
      headline: p.headline ?? null,
      basis: p.basis ?? null,
      pick_rule: p.pick_rule ?? null,
      runners: (p.runners ?? []).slice(0, 5),
      models_ranked: p.models_ranked ?? null,
    };
  }
  if (tool === 'cost_to_run') {
    const v = (x) => ({
      venue: x.venue, label: x.label, listed: x.listed === true, rank: x.rank ?? null,
      input_usd_per_1m: x.input_usd_per_1m ?? null, output_usd_per_1m: x.output_usd_per_1m ?? null,
      cached_input_usd_per_1m: x.cached_input_usd_per_1m ?? null,
      input_basis: x.input_basis ?? null, daily_usd: x.daily_usd ?? null, monthly_usd: x.monthly_usd ?? null,
      ...(x.note ? { note: x.note } : {}),
    });
    return {
      generated_at: p.generated_at ?? null,
      day: p.day ?? null,
      read_at: p.read_at ?? null,
      snapshot_url: p.snapshot_url ?? null,
      pinned: p.pinned === true,
      model: p.model ?? null,
      workload: p.workload ?? null,
      assumptions: p.assumptions ?? null,
      venues: (p.venues ?? []).map(v),
      ranking: p.ranking ?? [],
      venues_listed: p.venues_listed ?? null,
      cheapest: p.cheapest ?? null,
      priciest: p.priciest ?? null,
      saving: p.saving ?? null,
      cache: p.cache ?? null,
      basis: p.basis ?? null,
      note: p.note ?? null,
    };
  }
  if (tool === 'price_history') {
    // v38: the compact answer — the summary in full, the newest days in full and the oldest three
    // as day + cheapest posted list, so the excerpt stays readable in a chat window
    const compactDay = (d) => ({
      day: d.day,
      stored: d.stored === true,
      coverage: d.coverage ?? null,
      listed_venues: d.listed_venues ?? null,
      venues: Object.fromEntries(Object.entries(d.venues ?? {}).map(([k, v]) => [k, {
        input: v.input ?? null, output: v.output ?? null, kind: v.kind ?? null,
        listed: v.listed === true,
        ...(v.missing_reason ? { missing_reason: v.missing_reason } : {}),
      }])),
      cheapest_posted_list: d.cheapest_posted_list ?? null,
      cheapest_including_asks: d.cheapest_including_asks ?? null,
      ...(d.missing_reason ? { missing_reason: d.missing_reason } : {}),
    });
    const days = Array.isArray(p.days) ? p.days : [];
    return {
      generated_at: p.generated_at ?? null,
      slug: p.slug ?? null,
      model: p.model ?? null,
      params: p.params ?? null,
      summary: p.summary ?? null,
      snapshot: p.snapshot ?? null,
      source: p.source ? {
        stored_data: p.source.stored_data ?? null,
        fresh_read: p.source.fresh_read === true,
        stored_days_read: p.source.stored_days_read ?? null,
        stored_days_in_window: p.source.stored_days_in_window ?? null,
        snapshot_days: (p.source.snapshot_days ?? []).slice(-6),
      } : null,
      days_count: days.length,
      days: days.slice(-6).map(compactDay),
      days_omitted: Math.max(0, days.length - 6),
      note: p.note ?? null,
    };
  }
  return p;
}

/** The argument list of a tool as one readable line, from its inputSchema (the page shows the same
 *  schema the client gets at tools/list, so the two can never drift apart). */
export function toolArgsLine(tool) {
  const props = tool?.inputSchema?.properties ?? {};
  const req = new Set(tool?.inputSchema?.required ?? []);
  // an anyOf of required lists (e.g. [{required:['model']},{required:['slug']}]) means "one of
  // these", not "all of these": those names are marked optional individually and the group is
  // spelled out once at the end
  const anyOf = Array.isArray(tool?.inputSchema?.anyOf) ? tool.inputSchema.anyOf : [];
  const anyOfGroup = anyOf.map((a) => (Array.isArray(a?.required) ? a.required : [])).filter((g) => g.length);
  const anyOfNames = new Set(anyOfGroup.flat());
  const names = Object.keys(props);
  if (!names.length) return 'no arguments';
  const parts = names.map((n) => {
    const s = props[n] ?? {};
    const type = s.type ?? (Array.isArray(s.enum) ? 'string' : 'any');
    const bits = [type];
    if (s.default !== undefined) bits.push(`default ${JSON.stringify(s.default)}`);
    if (s.minimum !== undefined && s.maximum !== undefined) bits.push(`${s.minimum}..${s.maximum}`);
    if (Array.isArray(s.enum) && !(s.enum.length === 1 && s.enum[0] === s.default)) bits.push(s.enum.map((v) => JSON.stringify(v)).join('|'));
    if (s.pattern) bits.push(`pattern ${s.pattern}`);
    const need = req.has(n) && !anyOfNames.has(n);
    return `${n}${need ? ' (required)' : ''}: ${bits.join(', ')}`;
  });
  // "one of" groups: singletons read as "one of: model | slug", longer groups as written
  const singles = anyOfGroup.filter((g) => g.length === 1).map((g) => g[0]);
  if (singles.length) parts.push(`one of: ${singles.join(' | ')}`);
  for (const group of anyOfGroup) if (group.length > 1) parts.push(`one of: ${group.join(' | ')}`);
  return parts.join(' · ');
}

const TOOL_ARGS_EXAMPLE = {
  get_model_price: { model: 'gemini-4-carbon' },
  cheapest_models: { n: 3 },
  price_changes: {},
  price_index: {},
  diem: {},
  venue_leaderboard: { basis: 'input', min_venues: 2 },
  inference_index: { basket: 'popular', min_venues: 3 },
  daily_finding: {},
  cost_to_run: { model: 'gemini-4-carbon', calls_per_day: 100, cache_hit: 0.5, days: 30 },
  price_history: { model: 'gemini-4-carbon', days: 30 },
  venue_spread: { pair: 'venice:openrouter', basis: 'blend', scope: 'posted_list' },
  premium_streak: { venue: 'venice', days: 14, n: 5 },
};

/** GET /mcp for a browser (Accept: text/html): the install page — how to put the board's prices
 *  inside a developer's own AI agent. One copy-paste config block per client, a raw curl example
 *  with a real tools/call result, all 5 tools with their arguments and one example output each.
 *  Self-contained: no external asset, no script, dark-mode friendly, fits a 390px phone.
 *  `examples` is { toolName: excerpt } from a live read (or null when the read failed: the page then
 *  says the example could not be read, never a made-up number). */
export function mcpDescriptionHtml(origin = '', { examples = null, fetchedAt = null } = {}) {
  const d = mcpDescription(origin);
  const base = String(origin ?? '').replace(/\/+$/, '');
  const endpoint = d.endpoint;
  const ex = examples && typeof examples === 'object' ? examples : null;
  const curlInit = `curl -s ${endpoint} \\
  -H 'content-type: application/json' \\
  -d '${JSON.stringify(d.examples.initialize)}'`;
  const initResult = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: MCP_SERVER_INFO,
      capabilities: { tools: {} },
      instructions: MCP_INSTRUCTIONS,
    },
  };
  const callTool = 'cheapest_models';
  const callArgs = TOOL_ARGS_EXAMPLE[callTool];
  const curlCall = `curl -s ${endpoint} \\
  -H 'content-type: application/json' \\
  -H '${MCP_SESSION_HEADER}: <the id the initialize answered with>' \\
  -d '${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: callTool, arguments: callArgs } })}'`;
  const callExcerpt = ex?.[callTool] ?? null;
  const callResult = {
    jsonrpc: '2.0',
    id: 2,
    result: { content: [{ type: 'text', text: JSON.stringify(callExcerpt ?? { unavailable: true, note: 'the live read was unavailable when this page was rendered; call the endpoint for today\'s result' }, null, 1) }] },
  };
  const claudeDesktopJson = JSON.stringify({
    mcpServers: { 'inference-price-board': { command: 'npx', args: ['-y', 'mcp-remote', endpoint] } },
  }, null, 1);
  const httpClientJson = JSON.stringify({
    mcpServers: { 'inference-price-board': { type: 'http', url: endpoint } },
  }, null, 1);
  const toolPanels = d.tools.map((t) => {
    const out = ex ? ex[t.name] ?? null : null;
    const exampleJson = out === null
      ? '{ "unavailable": true, "note": "the live read was unavailable when this page was rendered" }'
      : JSON.stringify(out, null, 1);
    const args = TOOL_ARGS_EXAMPLE[t.name] ?? {};
    const callLine = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: t.name, arguments: args } });
    return `<div class="panel">
  <h2 class="mono">${esc(t.name)}</h2>
  <p>${esc(t.description)}</p>
  <p class="tiny muted">Arguments: ${esc(toolArgsLine(t))}</p>
  <pre>${esc(callLine)}</pre>
  <p class="tiny muted">Example output${fetchedAt ? ` (read ${esc(fetchedAt)})` : ''}:</p>
  <pre>${esc(exampleJson)}</pre>
</div>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Install the inference price board in your agent (MCP)</title>
<meta name="description" content="Install page for the inference price board's MCP server: live AI inference prices per 1M tokens across Venice, OpenRouter, AntSeed, DeepInfra and Surplus Intelligence. Keyless, free, read-only. Copy-paste config for Claude, Cursor, VS Code and Windsurf.">
<style>:root{--bg:#0e1116;--panel:#161b22;--panel2:#1c232c;--line:#2a3340;--txt:#e6edf3;--dim:#93a1b1;--accent2:#79c0ff}
*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
body{padding:14px 12px 40px;max-width:760px;margin:0 auto}
h1{font-size:21px;line-height:1.2;margin:2px 0 6px}h2{font-size:15px;margin:0 0 6px}
a{color:var(--accent2);text-decoration:none}a:hover{text-decoration:underline}
.muted{color:var(--dim)}.tiny{font-size:12px}
.mono,pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
pre{overflow-x:auto;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:8px;margin:6px 0 0;max-width:100%;white-space:pre-wrap;overflow-wrap:anywhere}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;margin-top:10px}
.key{display:inline-block;border:1px solid var(--line);border-radius:6px;padding:1px 6px;font-size:12px;color:var(--dim)}
footer{margin-top:26px;font-size:12px;color:var(--dim);border-top:1px solid var(--line);padding-top:12px}</style>
</head>
<body>
<p class="tiny"><a href="/">← price board</a> · <a href="/stats">statistics</a> · <a href="/changes">changes</a> · <a href="/calculator">calculator</a> · <a href="/llms.txt">llms.txt</a></p>
<h1>Put the price board in your agent</h1>
<p class="muted">A Model Context Protocol server over Streamable HTTP (JSON-RPC 2.0, JSON responses, no SSE). Your agent can ask it what a model costs on each venue, the cheapest models, the day's price changes, the daily price index and DIEM counts. <span class="key">keyless</span> <span class="key">free</span> <span class="key">read-only</span></p>
<div class="panel">
  <h2>Endpoint</h2>
  <pre>${esc(endpoint)}</pre>
  <p class="tiny muted">No API key, no sign-up, nothing to install on the server side. CORS <span class="mono">*</span>. Answers are cached 10 minutes (<span class="mono">?fresh=1</span> bypasses it). Every price is USD per 1M tokens; blended = 0.75 x input + 0.25 x output; a failed source read is null (unavailable), never 0.</p>
  <p class="tiny muted">v53/v54/v60: listed in the Official MCP Registry (<a href="https://registry.modelcontextprotocol.io">registry.modelcontextprotocol.io</a>) under the domain-verified namespace <span class="mono">dev.workers.automato.app-runway</span> as five named entries: <span class="mono">dev.workers.automato.app-runway/price-board</span> (title "Inference Price Board"), <span class="mono">dev.workers.automato.app-runway/inference-prices</span> (title "Inference Prices"), <span class="mono">dev.workers.automato.app-runway/venice-prices</span> (title "Venice Inference Prices"), <span class="mono">dev.workers.automato.app-runway/antseed-prices</span> (title "AntSeed Seller Prices") and <span class="mono">dev.workers.automato.app-runway/llm-prices</span> (title "LLM Inference Prices") — the registry searches the server name only, so each name carries the words people type (price-board, inference prices, venice, antseed, llm prices). The verification marker is <a href="/.well-known/mcp-registry-auth" class="mono">/.well-known/mcp-registry-auth</a>; every entry, its manifest and its last publish result are at <a href="/api/registry/status" class="mono">/api/registry/status</a>.</p>
</div>
<div class="panel">
  <h2>Claude Desktop / Claude Code</h2>
  <p class="tiny muted">Claude Code, one command:</p>
  <pre>claude mcp add --transport http inference-price-board ${esc(endpoint)}</pre>
  <p class="tiny muted">Claude Desktop (or any client that only launches stdio servers) — bridge to the remote URL with <span class="mono">mcp-remote</span>:</p>
  <pre>npx -y mcp-remote ${esc(endpoint)}</pre>
  <p class="tiny muted">…or as a Claude Desktop config entry (<span class="mono">claude_desktop_config.json</span>):</p>
  <pre>${esc(claudeDesktopJson)}</pre>
</div>
<div class="panel">
  <h2>Cursor / VS Code / Windsurf</h2>
  <p class="tiny muted">A remote MCP server entry with the http transport (Cursor: <span class="mono">.cursor/mcp.json</span>; VS Code: <span class="mono">.vscode/mcp.json</span>; Windsurf: <span class="mono">mcp_config.json</span>):</p>
  <pre>${esc(httpClientJson)}</pre>
</div>
<div class="panel">
  <h2>Raw curl: initialize</h2>
  <pre>${esc(curlInit)}</pre>
  <p class="tiny muted">Response:</p>
  <pre>${esc(JSON.stringify(initResult, null, 1))}</pre>
</div>
<div class="panel">
  <h2>Raw curl: tools/call</h2>
  <pre>${esc(curlCall)}</pre>
  <p class="tiny muted">Response${fetchedAt ? ` (a real result, read ${esc(fetchedAt)})` : ''}:</p>
  <pre>${esc(JSON.stringify(callResult, null, 1))}</pre>
  <p class="tiny muted">A batch is an array of messages; a notification such as <span class="mono">notifications/initialized</span> gets HTTP 202 with no body. Methods: ${esc(d.methods.join(', '))}. Errors: -32700 parse, -32600 invalid request, -32601 unknown method, -32602 bad params. A bad tool name, bad args or an unknown model is a <span class="mono">tools/call</span> result with <span class="mono">isError:true</span> and an honest message.</p>
</div>
<div class="panel">
  <h2>Sessions (<span class="mono">${esc(MCP_SESSION_HEADER)}</span>)</h2>
  <p class="tiny muted">An <span class="mono">initialize</span> answers with an <span class="mono">${esc(MCP_SESSION_HEADER)}</span> response header (a fresh id, or the one you sent back) and remembers the <span class="mono">clientInfo.name</span> you gave for that session. Send that header back on every later request and each <span class="mono">tools/call</span> is attributed to your client in <a href="/api/usage" class="mono">/api/usage</a> (<span class="mono">mcp_tool_calls.by_client</span>). The same session header lets the board tell a conversation from a list: a session is <span class="mono">dependent</span> in <span class="mono">mcp_tool_calls.sessions</span> when a <span class="mono">tools/call</span> passed an argument (a model slug, source name, venue or model id) that had appeared in the result of an earlier call in that session, otherwise <span class="mono">independent</span> (a list or a probe). Optional: a request with no session header still works, and is counted as <span class="mono">unattributed</span> — never guessed from the user-agent or the body; so is a request that sends an id the board never issued, since that is not a session. The id is a label you echo back, not a secret: it grants nothing and reads nothing.</p>
</div>
<div class="panel">
  <h2>Tools (${d.tools.length})</h2>
  <p class="tiny muted">${esc(d.tool_names.join(', '))} — <span class="mono">tools/list</span> returns these with their full JSON Schema <span class="mono">inputSchema</span>.</p>
</div>
${toolPanels}
<div class="panel">
  <h2>For directories and registries</h2>
  <p class="tiny muted">Server card: <a href="/.well-known/mcp.json" class="mono">/.well-known/mcp.json</a> (also at <a href="/.well-known/mcp/server-card.json" class="mono">/.well-known/mcp/server-card.json</a>). Machine-readable docs: <a href="/llms.txt" class="mono">/llms.txt</a>. The whole board: <a href="${esc(base)}/">${esc(base)}/</a>. Protocol versions: ${esc(d.protocol_versions_supported.join(', '))}.</p>
  <p class="tiny muted">Directories and catalogs: the AI Catalog is <a href="/.well-known/ai-catalog.json" class="mono">/.well-known/ai-catalog.json</a> (specVersion 1.0, entry type <span class="mono">application/mcp-server-card+json</span>) and its entry points at the MCP server card <a href="/.well-known/mcp-server-card.json" class="mono">/.well-known/mcp-server-card.json</a> (PulseMCP-style, remote open and free). The plain MCP v1 server card is also at <a href="/mcp/server-card" class="mono">/mcp/server-card</a>.</p>
</div>
<footer>
  <p>Keyless, free, read-only. ${esc(d.units)}. Nothing here is investment advice; DIEM is counts only, never a price.</p>
  <p>JSON: <a href="/api/prices" class="mono">/api/prices</a> · <a href="/api/stats" class="mono">/api/stats</a> · <a href="/llms.txt" class="mono">/llms.txt</a> · board: <a href="${esc(base)}/">${esc(base)}/</a></p>
</footer>
</body>
</html>`;
}
