# chit402-mcp

MCP server for Chit402. Paid `POST /v1/chat/completions` door. Signed ES256 receipt with `verify_url` after USDC settles.

**Paid door:** `list_models`, then `chat_completions`. Every call is x402 USDC on Base or Solana, with a $0.002 floor. The demo key pays the same as a caller with no API key.

Zero config talks to https://api.chit402.com.

npm: `chit402-mcp` 0.6.0 (depends on `xfuel-mcp` ^0.6.0). Registry: `io.github.XFuel-Lab/chit402-mcp`. Docs: https://chit402.com

**Paying that host moves real USDC on Base or Solana.** MCP does not hold a private key to pay.

`CHIT402_*` environment names win over `XFUEL_*` aliases. The API URL must be https (http only for localhost, 127.0.0.1, or ::1). `--http` binds 127.0.0.1 unless you set a host, and a non-loopback bind requires `CHIT402_MCP_AUTH_TOKEN` or `XFUEL_MCP_AUTH_TOKEN`.

## Run

```bash
npx chit402-mcp
npx chit402-mcp --http --port 3033
CHIT402_API_KEY=your-key CHIT402_API_URL=https://your-host npx chit402-mcp
```

## Claude / Cursor Config

```json
{
  "mcpServers": {
    "chit402": {
      "command": "npx",
      "args": ["-y", "chit402-mcp"],
      "env": { "CHIT402_API_URL": "https://api.chit402.com" }
    }
  }
}
```

## Tools

| Tool | Purpose |
|------|---------|
| `chat_completions` | Paid text generation. Default model `xfuel/auto`. $0.002 floor, x402 USDC on Base or Solana. |
| `list_models` | Live catalog: hub, pricing, availability |
| `quote_task` | Price preview. Does not spend USDC. |
| `verify_receipt` | `chit402-verify` verdict for one receipt. Issuer host only. |
| `register_agent` | Bind an agent wallet and receive `agent_id` |
| `get_agent_book` | Read-only possession-gated spend for one agent. No budget input. |
| `get_health` | API health |

## Documentation

- [Chit402 Docs](https://chit402.com)
- [API Reference](https://api.chit402.com)

## License

Apache-2.0
