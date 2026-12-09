# Chit402

Pay an x402 call on Base or Solana through api.chit402.com, keep the signed receipt and its verify_url, and check the receipt offline with [chit402-verify](https://www.npmjs.com/package/chit402-verify).

Site: https://www.chit402.com

## What it ships

One skill, `skills/chit402-receipt`. This version does not ship an MCP server.

## Install

This directory is the plugin root. The manifest is `.grok-plugin/plugin.json`.

To list it in the xAI plugin marketplace, add a remote catalog entry for `https://github.com/XFuel-Lab/chit402.git`, set `source.path` to `grok-plugin`, and pin `source.sha` to a full commit. That listing is a separate pull request on [xai-org/plugin-marketplace](https://github.com/xai-org/plugin-marketplace).

Offline check, on a receipt file you already saved:

```bash
npx chit402-verify receipt.json --json
```

## Network and credentials

The skill calls these endpoints:

- `https://api.chit402.com` for the x402 challenge, the paid call, and the receipt
- `https://api.wallet.paysponge.com` only when the agent already has a Sponge wallet key

Put `CHIT_API_KEY` in the environment for the Chit402 door. A Sponge path uses `SPONGE_API_KEY` the same way. Sign the payment with the wallet client. Do not paste a private key into the skill or the chat.
