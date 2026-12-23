# Changelog: xfuel-mcp

All notable changes to the Chit402 MCP server are documented here. This project adheres to
[Semantic Versioning](https://semver.org/).

## Unreleased

### Added
- `get_weekly_book`: read-only `POST /v1/agents/:agent_id/book?view=weekly`. Session is `CHIT402_BOOK_TOKEN` on stdio (fallback `CHIT_BOOK_TOKEN`), never a tool argument. The package HTTP transport does not reuse that env token.
- `get_book_export`: read-only `GET /v1/agents/:agent_id/book/export?format=json`. Same session rule.
- Reported OpenRouter rows appear only when the OpenRouter book was bound to the `agent_id` at creation. Unbound `orb_` books are not reachable by `agent_id` session in v1.
- Committed `shared/book-read.mjs` holds the shared projection, strict validators, and `totals_by_trust` with zero MCP SDK or zod runtime imports.
- Book-read tools reject a `CHIT402_BOOK_TOKEN` that is not a valid header value, never echo unknown input key names, and copy only allowlisted summary, coverage, and totals fields. Export coverage keeps the issuer signature so a holder can still check the coverage hashes.

## 0.6.0

### Added
- A response that carries `chit402_pending` is shown as `PENDING: signed promise, still awaiting an anchor`, with `pending_id`, the deadline, and `verify_url` labeled as unsigned copies, and a pointer to `chit402-verify`. A 409 `payment_outcome_held` body says the payment was received, the completion cannot be resent, not to pay again, and to fetch the statement from `verify_url` with the original payment header. Unsigned copies of `verify_url` and `pending_id` also drop bidi overrides and isolates, and U+200B through U+200F, U+061C, and U+FEFF. Not published.

### Removed
- Board and bounty tools are gone. `src/board.ts` is deleted.
- These tools are gone: `get_proof`, `verify_proof`, `verify_model_commitment`, `get_validation_status`, `get_provider_stake`, `get_verified_quote`, `submit_inference`, `get_task_status`, `get_book`, `get_my_stats`.
- The `ethers` dependency is gone, along with the RPC and contract address environment variables those tools used.
- `get_agent_book` no longer accepts `budget`, so the MCP cannot set or clear a cap.

### Changed
- Seven tools remain: `chat_completions`, `list_models`, `quote_task`, `verify_receipt`, `register_agent`, `get_agent_book`, `get_health`.
- `chat_completions` is the paid door. It costs at least $0.002 in USDC on Base or Solana (x402). The demo key pays the same as a caller with no key. Each call returns a signed ES256 receipt and `verify_url`. SP1 settlement proofs are not offered.
- `quote_task` no longer mentions the old one-cent floor or the legacy theta fuel rail.
- The server reports itself as `chit402-mcp`.
- The API base URL must be https. http is allowed only for localhost, 127.0.0.1, or ::1.
- `CHIT402_*` environment names win over `CHIT_*`, which win over `XFUEL_*`.
- Every outbound API call refuses redirects, keyed or not. Keys and sessions are not logged.
- `CHIT402_API_KEY` and `CHIT_API_KEY` are sent only to `api.chit402.com`, a `*.chit402.com` host, or loopback. Any other https host gets no key and one stderr line. A Chit402 key is never sent to an `XFUEL_API_URL` host. `CHIT402_API_KEY` wins over `CHIT_API_KEY`.
- `XFUEL_API_KEY` is no longer sent to any host, including api.xfuel.app, so use `CHIT402_API_KEY`.
- The default API URL is `https://api.chit402.com`, owned by `src/config.ts`. It does not read the SDK default. `xfuel-sdk` is ^0.6.1.
- `--http` binds 127.0.0.1 unless a host is set. Binding any other host requires `CHIT402_MCP_AUTH_TOKEN` or `XFUEL_MCP_AUTH_TOKEN`. The bearer is compared in constant time. Host and Origin must be loopback or the configured host. Auth runs before the body is parsed.
- Publish order, when these versions are released: `xfuel-sdk` 0.6.1, then `xfuel-mcp` 0.6.0, then `chit402-mcp` 0.6.0.
- `packages/mcp/server.json` is the registry manifest for `io.github.XFuel-Lab/chit402-mcp` version 0.6.0, repo `XFuel-Lab/chit402`, npm package `chit402-mcp`.
- The `chit402-mcp` alias is 0.6.0 and depends on `xfuel-mcp` ^0.6.0.
- This changelog entry is the source change only. It does not publish to npm or the MCP registry.

## 0.5.0: Verifier upgrade

### Changed
- **`verify_receipt` uses `chit402-verify` ^0.4.11** in place of `@xfuel/verify` ^0.1.0, and runs the same check as the `chit402-verify` CLI.
- **Three-way verdict.** `verify_receipt` returns `result` (`VERIFIED`, `INVALID` or `COULD_NOT_CHECK`), `exit_code` (0, 1, 2), `reason`, `message`, `scope`, `receipt_id` and `checks`. It no longer returns `overall`, the raw receipt, or a verification object. `scope: "public"` means the public attestation verified (amount, payee, tx, log position; payer not claimed).
- **Issuer host only.** The receipt is fetched from `https://api.chit402.com/receipt/<id>`. A `verify_url` on `api.xfuel.app` is read from `api.chit402.com`. Any other host, a non-https URL, credentials, an IP address, a port, a path other than `/receipt/<id>`, or a redirect is refused. `task_id` is read from the issuer host, not from the configured API URL.
- **Removed inputs:** `fetch_jwks`, `check_payer` and `check_nullifier`. The payer check always runs, as in the CLI.
- Not published.

## 0.4.1: MCP book + receipt door

### Added
- **`verify_receipt`**: offline receipt verification via `@xfuel/verify` (default prove-it path).
- **`get_book`**: alias of `get_agent_book` for Eliza / Cursor clients. Removed in 0.6.0.
- **Top-level `verify_url`** on receipt-bearing tools (`structuredContent` plus summary text).
- **`CHIT402_*` / `CHIT_*` env aliases** for API URL and key (xfuel names still accepted).
- **`budget` on book tools**: optional prepaid ceiling. Removed in 0.6.0.
- **`npm run smoke`**: local tool-registration smoke script.

### Changed
- Book and receipt tools documented as the product path. SP1 tools were optional at this version.

## 0.4.0: Chit402 public cutover

### Changed
- **Chit402 branding.** Package description and README now reference Chit402. Package name remains `xfuel-mcp` for compatibility.
- **API endpoints.** Docs now reference https://api.chit402.com (alias: https://api.xfuel.app).
- **xfuel-sdk ^0.6.0.** Requires the SDK with ES256/JWKS receipt verification helpers.

## 0.3.1: Initial published release

- MCP server for chat completions, task submission, quotes, proofs, and settlement.
- Tools at this version: `chat_completions`, `list_models`, `submit_inference`, `register_agent`, `get_agent_book`, `get_task_status`, `get_proof`, `verify_proof`, `quote_task`, `get_health`, `verify_model_commitment`, `get_verified_quote`, `get_validation_status`, `get_provider_stake`, `get_my_stats`.
- Runs over stdio or streamable HTTP.
