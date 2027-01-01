# registry/ — Official MCP Registry manifest for the board's /mcp

`server.json` is the manifest for the Official MCP Registry (https://registry.modelcontextprotocol.io),
schema `2025-12-11`, published under the domain-verified namespace
`dev.workers.automato.app-runway/price-board`. `test/registry.test.mjs` checks it against that
schema's rules and against the board's own constants (name = reverse-DNS of the board host, version
= package.json / BOARD_VERSION, the one streamable-http remote = `https://app-runway.automato.workers.dev/mcp`).

## Domain verification (HTTP method)

The board serves its public half at

    GET https://app-runway.automato.workers.dev/.well-known/mcp-registry-auth
    -> v=MCPv1; k=ed25519; p=<raw 32-byte Ed25519 public key, base64>\n

The constant `MCP_REGISTRY_HTTP_PUBKEY` in `worker/mcp.js` is that public key. The registry fetches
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
manifest verbatim to `/v0/publish` with `Authorization: Bearer <registry_token>`.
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

## Publishing from inside the worker (v44)

The worker can publish itself: `POST https://app-runway.automato.workers.dev/api/registry/publish` (also
`/registry/publish`) lazily generates an Ed25519 keypair with WebCrypto, stores it base64 in D1
table `registry_key`, serves its public half at `/.well-known/mcp-registry-auth`, signs the current
UTC timestamp (RFC3339, no milliseconds) and POSTs `/v0.1/auth/http` (fallback `/v0/auth/http`) then
`/v0.1/publish` (fallback `/v0/publish`) with the `server.json` manifest. One attempt per 60 seconds
(a second call is 429); the response is compact JSON `{ok, stage, status, detail}` and never carries
the private key or token.
