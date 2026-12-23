# Chit402 MCP (`xfuel-mcp` / `chit402-mcp`)

MCP server for Chit402. Nine tools. The paid door is `chat_completions`.

**Paid door:** `list_models`, then `chat_completions` (`POST /v1/chat/completions`). Every call is x402 USDC on Base or Solana, with a $0.002 floor. The demo key pays the same as a caller with no API key. The response includes a signed ES256 receipt and `verify_url`.

**Book:** `register_agent`, then `get_agent_book` (read-only, possession-gated last-N spend). `get_weekly_book` reads the weekly view. `get_book_export` reads the JSON audit pack. These book tools do not set or clear a budget. On stdio, the weekly and export tools take the possession session from `CHIT402_BOOK_TOKEN` (fallback `CHIT_BOOK_TOKEN`), never from tool arguments or chat. The package HTTP transport does not reuse that env token. Reported OpenRouter rows appear only when the OpenRouter book was bound to the `agent_id` at creation. Unbound `orb_` books are not reachable by `agent_id` session in v1.

**Prove it:** `verify_receipt` (the `chit402-verify` verdict: VERIFIED, INVALID, or COULD_NOT_CHECK; issuer host only). SP1 settlement proofs are not offered. A chat body that carries `chit402_pending` is shown as PENDING: a signed promise, still awaiting an anchor. It is not a receipt. A 409 `payment_outcome_held` handle says the payment was received and the completion cannot be resent.

**Price and health:** `quote_task`, `get_health`.

Zero config talks to https://api.chit402.com. Paying that host moves real USDC on Base or Solana. MCP does not take a human private key. The payer stays client-side.

npm implementation: `xfuel-mcp` 0.6.0. Public package: `chit402-mcp` 0.6.0. Registry: `io.github.XFuel-Lab/chit402-mcp`.

## Run

```bash
npx chit402-mcp
# or
npx xfuel-mcp

npx chit402-mcp --http --port 3033

CHIT402_API_KEY=your-key CHIT402_API_URL=https://your-host npx chit402-mcp
```

`CHIT402_*` environment names win over `CHIT_*`, which win over `XFUEL_*`. The API base URL must be https. http is allowed only for localhost, 127.0.0.1, or ::1. `--http` binds `127.0.0.1` unless `--host` / `CHIT402_MCP_HOST` says otherwise. A non-loopback bind requires `CHIT402_MCP_AUTH_TOKEN` or `XFUEL_MCP_AUTH_TOKEN`. Requests that send an API key or a book session do not follow redirects. Keys and sessions are not logged.

Claude / Cursor stdio config:

```json
{
  "mcpServers": {
    "chit402": {
      "command": "npx",
      "args": ["-y", "chit402-mcp"],
      "env": {
        "CHIT402_API_URL": "https://api.chit402.com"
      }
    }
  }
}
```

## Example tool result (`chat_completions`)

Receipt-bearing tools return **structuredContent** with a top-level `verify_url`:

```json
{
  "model": "xfuel/auto",
  "choices": [{ "message": { "role": "assistant", "content": "Hello." } }],
  "xfuel": {
    "task_id": "openai-abc123",
    "verify_url": "https://api.chit402.com/receipt/openai-abc123",
    "payment": { "rail": "x402" }
  },
  "task_id": "openai-abc123",
  "verify_url": "https://api.chit402.com/receipt/openai-abc123"
}
```

Human-readable `content[0].text` also includes `Verify/share:` for clients that only render text.

A collected call can return the book session in the `x-xfuel-book-session` response header, not in the receipt body. The header is not CORS-exposed. Browsers get a session via register or rotate.

## Tools

| Tool | Purpose |
|------|---------|
| `chat_completions` | Paid `POST /v1/chat/completions`. x402 USDC on Base or Solana, $0.002 floor. Returns top-level `verify_url`. |
| `list_models` | Live catalog: hub, modality, pricing, availability |
| `quote_task` | Price preview. Unknown models are not a real quote. Does not spend USDC. |
| `verify_receipt` | `chit402-verify` verdict (exit 0 / 1 / 2 and a reason), fetched from the issuer host only |
| `register_agent` | `POST /v1/agents/register`. Bind `agentWallet` plus a collected receipt, or pay the $0.002 stamp, and receive `agent_id` |
| `get_agent_book` | Read-only possession-gated last-N collected spend. No budget input. |
| `get_weekly_book` | Read-only weekly book. Session from `CHIT402_BOOK_TOKEN` on stdio. |
| `get_book_export` | Read-only JSON audit export. Session from `CHIT402_BOOK_TOKEN` on stdio. |
| `get_health` | API health and fee config |

### API gaps (honest)

- **Book** requires a possession `session` from `register_agent`. Demo receipts do not qualify for registration.
- **Weekly book and JSON export** on stdio read `CHIT402_BOOK_TOKEN` or `CHIT_BOOK_TOKEN`. Do not paste the session into chat or tool arguments.
- A budget cap, when one exists, is set on the gateway. This MCP tool only reads the book.
- Book policy, assign, dispute, ingest, rotate, and lineage endpoints exist on the gateway and are not MCP tools. Call HTTP if you need them.
- **Payment** for the paid door is x402, client-side. MCP does not take a private key.

## Test / smoke

```bash
cd packages/mcp
npm install
npm test
npm run smoke
```

## Publish (maintainers)

Publish in this order, and not before the packages exist on npm:

1. `xfuel-sdk` 0.6.1
2. `xfuel-mcp` 0.6.0
3. `chit402-mcp` 0.6.0

`xfuel-mcp` depends on `xfuel-sdk` ^0.6.1. A clean install of ^0.6.0 resolves a different, deprecated `xfuel-sdk` 0.6.0 whose default host is `https://api.xfuel.app`. The MCP default is `https://api.chit402.com` inside `src/config.ts`. It does not read the SDK default. Do not publish from this cleanup by itself.

A `CHIT402_API_KEY` or `CHIT_API_KEY` is sent only when the resolved host is `api.chit402.com`, a `*.chit402.com` host, or loopback. Any other https host gets no key, and the process writes one stderr line. A Chit402 key is never attached to an `XFUEL_API_URL` host.

```powershell
cd packages/mcp
npm publish --access public --auth-type=web
```

See [../sdk/PUBLISHING.md](../sdk/PUBLISHING.md).

## Docs

- [docs/M2M_API.md](../../docs/M2M_API.md)
- [docs/CHAT_COMPLETIONS_GATEWAY.md](../../docs/CHAT_COMPLETIONS_GATEWAY.md)
- [Agent playbook](../agent-skills/AGENT_PLAYBOOK.md)
