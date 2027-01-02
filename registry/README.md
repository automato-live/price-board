# registry/ — Official MCP Registry manifest for the board's /mcp

`server.json` is the manifest for the Official MCP Registry (https://registry.modelcontextprotocol.io),
schema `2025-12-11`, published under the domain-verified namespace
`dev.workers.automato.app-runway`. From v54 it carried two named entries; `v60` carries FIVE
(`entries`): `price-board` -> `.../price-board` (title "Inference Price Board"),
`inference-prices` -> `.../inference-prices` (title "Inference Prices"),
`venice-prices` -> `.../venice-prices` (title "Venice Inference Prices"),
`antseed-prices` -> `.../antseed-prices` (title "AntSeed Seller Prices") and
`llm-prices` -> `.../llm-prices` (title "LLM Inference Prices"), with the first entry's
manifest at the top level. The registry's search matches the server NAME substring only and its
schema caps the description at 100 characters, so each of the three new names carries the words
people type (venice, antseed, llm / llm-prices) and each of their descriptions names Venice,
OpenRouter, AntSeed, Surplus, DeepInfra prices and the /mcp endpoint within the cap: a search for
`venice`, `antseed` or `llm` now returns the board. Every entry points at the same server
(`https://app-runway.automato.workers.dev/mcp`) under the same domain-verified namespace.
`test/v54.test.mjs` and `test/v60.test.mjs` keep this file equal to
`registryServerJson(BOARD_VERSION)`. `test/registry.test.mjs` checks it against that
schema's rules and against the board's own constants (name = reverse-DNS of the board host, version
= package.json / BOARD_VERSION, the one streamable-http remote = `https://app-runway.automato.workers.dev/mcp`).

## Domain verification (HTTP method)

The board serves its public half at

    GET https://app-runway.automato.workers.dev/.well-known/mcp-registry-auth
    -> v=MCPv1; k=ed25519; p=<raw 32-byte Ed25519 public key, base64>\n

The constant `MCP_REGISTRY_HTTP_PUBKEY` in `worker/mcp.js` is the fallback public key served
before the worker has generated its own pair in D1 (from v53 on the marker serves the stored
`mcp_registry_key` public key once `POST /api/registry/publish` has run). The registry fetches
the marker when it receives a signed timestamp, checks the Ed25519 signature over the timestamp
string, and returns a short-lived `registry_token` that authorizes publishing.

## Publishing (or re-publishing a new version)

The private key is **never** in this repository. Keep the PEM outside the project tree and pass its
path in (`--key` or `MCP_REGISTRY_KEY_PEM`):

    node scripts/registry-publish.mjs --key /secure/path/key.pem              # prints the auth JSON body
    node scripts/registry-publish.mjs --key /secure/path/key.pem --publish    # auth exchange, then POST server.json
    node scripts/registry-publish.mjs --key /secure/path/key.pem --publish --validate  # with online preflight

The helper signs the current UTC timestamp as `YYYY-MM-DDTHH:MM:SSZ` (second precision, no
milliseconds), POSTs `{domain, timestamp, signed_timestamp}` to `/v0.1/auth/http`, and POSTs the
manifest to `/v0/publish` with `Authorization: Bearer <registry_token>` (v54: `readServerJson` drops the
repo-only `entries` list, so the body is one entry's manifest — the default `price-board` entry; use
`POST /api/registry/publish {"entry":"venice-prices"}` — or `antseed-prices`, `llm-prices`,
`inference-prices`, or `all` for every one of the five entries).
Bump `server.json`'s version (and `package.json` / `BOARD_VERSION`, which tests keep equal) before
re-publishing: the registry rejects a version it already has.

## Key rotation (one process, private half in memory only)

`scripts/registry-rotate.mjs` does the whole rotation in a single process: it generates a new
Ed25519 keypair, writes the new raw 32-byte public key into `MCP_REGISTRY_HTTP_PUBKEY` in
`worker/mcp.js`, signs the current UTC timestamp with the private half (which is never written to
disk or printed), and prints the `/v0.1/auth/http` JSON body:

    node scripts/registry-rotate.mjs            # patches worker/mcp.js, prints {domain, timestamp, signed_timestamp}

Order matters: run it, **deploy**, confirm
`https://app-runway.automato.workers.dev/.well-known/mcp-registry-auth` serves the new pubkey, then
POST the printed body to `/v0.1/auth/http` promptly (the registry only accepts a fresh timestamp;
if it goes stale, run the rotation again and redeploy first). The printed self-check already verifies
the signature against the pubkey written into `worker/mcp.js`.

If you keep the signing key in a private store outside the repo instead, use
`scripts/registry-publish.mjs --key <pem>` (see above) and do not rotate.

## Publishing from inside the worker (v53/v54/v60 — the live path)

The worker publishes itself, with no key anywhere in the repo:

- `worker/registry.js` `ensureKey(env)` generates ONE Ed25519 keypair with WebCrypto
  (`crypto.subtle.generateKey({name:'Ed25519'}, true, ['sign','verify'])`) and stores it base64 in
  D1 table `mcp_registry_key` (id = 1, `pkcs8_b64`, `pub_b64`, `created_at`). A key stored by v44 in
  `registry_key` is migrated into `mcp_registry_key` on first use, so the marker stays the same.
- `GET /.well-known/mcp-registry-auth` (handled first in fetch) serves
  `v=MCPv1; k=ed25519; p=<pub_b64>\n`, `text/plain`, `Cache-Control: public, max-age=300`; before
  the first publish it serves the `MCP_REGISTRY_AUTH_MARKER` constant from `worker/mcp.js`. A failed
  D1 read is HTTP 503 with a class-only text body.
- `POST /api/registry/publish` (also `/registry/publish`) signs the current UTC timestamp
  (`YYYY-MM-DDTHH:MM:SSZ`, the timestamp string alone), POSTs `{domain, timestamp, signed_timestamp}`
  to `/v0.1/auth/http`, POSTs the manifest to `/v0.1/validate` (its issues array is the only upstream
  text returned, each truncated to 200 chars) and then to `/v0.1/publish` with
  `Authorization: Bearer <registry_token>`. It answers
  `{ok, version, name, auth:{status}, validate:{valid, issues, status}, publish:{status, server_id | error_class}, at}`
  — 200 published, 502 upstream failure, 503 storage — never the private key or the token. One run
  is in flight at a time (a second call awaits the same run); the last 10 attempts are kept in D1
  table `mcp_registry_publish` (`at`, `ok`, `steps`).
- v54: **multi-entry**. The registry searches the server NAME only, so one entry named `price-board`
  is found by "price-board" and nothing a stranger types. `REGISTRY_ENTRIES` in `worker/registry.js`
  is the list the worker publishes. v54 had two — `price-board` (`.../price-board`, title "Inference
  Price Board") and `inference-prices` (`.../inference-prices`, title "Inference Prices"); v60 adds
  the three searchable names `venice-prices` (title "Venice Inference Prices"), `antseed-prices`
  (title "AntSeed Seller Prices") and `llm-prices` (title "LLM Inference Prices"), so the default
  publish runs all five entries (15 upstream calls: auth, validate, publish each). `POST
  /api/registry/publish` takes an optional JSON body `{"entry":"inference-prices"}` (a short entry
  name, a full registry name, or `{"entries":[...]}`) to publish just those; with no body (or
  `{"entry":"all"}`) it publishes every entry in sequence, each with its own auth/validate/publish.
  It answers `{ok, version, name, published, failed, entries:[{entry, name, ok, version, auth,
  validate, publish, published_at, error_class, at}], auth, validate, publish, at}`; a single-entry
  run also mirrors the entry's fields at the top level. An unknown entry is 400 `unknown_entry` (with
  `valid_entries`, no upstream call), a non-JSON body 400 `bad_request`. Each entry's last result
  (name, version, ok, at, published_at, server_id, error_class) is kept in D1 table
  `mcp_registry_entries`.
- `GET /api/registry/status` shows the listing without the private key: namespace, default_entry,
  `entries` (every named entry with its manifest and `last_publish` {name, version, ok, at,
  published_at, server_id, error_class}), `entries_published`, auth domain, auth URL,
  `public_key_b64`, `key_source`, `auth_record`, `key_created_at`, the default entry's manifest and
  `last_publish`.

`worker/registry.js` `manifest(version, entry)` is the object published for one entry (default
`price-board`); `registry/server.json` is `registryServerJson(version)` checked in (its `entries`
list plus the default entry's manifest at the top level; test/v54.test.mjs and test/v60.test.mjs
assert they are equal).
