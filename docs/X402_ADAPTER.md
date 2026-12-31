# x402 Adapter

Flag-gated USDC payment rail for the gateway (`X402_ENABLED`).

- Module: `services/gateway/src/x402-adapter.js`
- Facilitators:
  - **Base** (default): CDP (`https://api.cdp.coinbase.com/platform/v2/x402`) or standard x402
  - **Solana** (optional): PayAI (`https://facilitator.payai.network`)
- CDP JWT auth: `services/gateway/src/cdp-jwt.js`
- Mock (dev): `services/gateway/src/x402-mock-facilitator.js`
- Tests: `services/gateway/test/x402-*.test.mjs`
- Mainnet ops: [MAINNET_X402_CHECKLIST.md](./MAINNET_X402_CHECKLIST.md)

Default rail: `usdc` on Base ([ADR 0002](adr/0002-base-settlement-home.md)).

## Base Sepolia (live public facilitator)

```
X402_ENABLED=true
X402_DEFAULT_RAIL=usdc
X402_FACILITATOR_PROVIDER=x402
X402_NETWORK=base-sepolia
X402_PAY_TO=0x<your-base-sepolia-treasury>
X402_USDC_PRICE_DEFAULT=10000
```

Facilitator default: `https://x402.org/facilitator` (no API key). Agent signs EIP-3009 `transferWithAuthorization` (see `xfuel-sdk/onchain`).

## Base mainnet (CDP facilitator)

```
X402_ENABLED=true
X402_FACILITATOR_PROVIDER=x402
X402_NETWORK=base
X402_PAY_TO=0x<Safe_or_Splits_on_Base>
CDP_API_KEY_ID=...
CDP_API_KEY_SECRET=...
```

If `X402_FACILITATOR_URL` is unset and `X402_NETWORK=base`, the gateway defaults to  
`https://api.cdp.coinbase.com/platform/v2/x402` and authenticates with a per-request EdDSA JWT. Full checklist: [MAINNET_X402_CHECKLIST.md](./MAINNET_X402_CHECKLIST.md).

## Challenge store

Spent nonces live in one JSON file. This file is opened only when x402 is enabled (`X402_ENABLED=true`). Outside `NODE_ENV=test` and `NODE_ENV=development` the default path is `data/x402-challenges.json`, relative to the gateway process working directory (`services/gateway` when you start it from there). `X402_CHALLENGE_STORE` overrides it and is also resolved from that working directory. Boot does not create the file. A missing file refuses x402, so a volume that disappeared cannot look like a fresh spent-set.

On a new host with x402 enabled, create the empty store once before the first start, from that same working directory:

```bash
mkdir -p data
printf '%s\n' '{"map":[],"spent":[],"authSpent":[],"txSpent":[],"txFacts":[],"pending":[]}' > data/x402-challenges.json
```

Create that file only on a host that has never settled. Do not write a new one over a path whose store was lost.

## Solana mainnet (PayAI facilitator, optional)

```
X402_SOLANA_ENABLED=true
X402_SOLANA_PAY_TO=<Solana_recipient_wallet_address>
X402_SOLANA_FACILITATOR_URL=https://facilitator.payai.network
X402_SOLANA_NETWORK=solana
```

When enabled, the 402 challenge includes a second `accepts` entry for Solana USDC.
Solana payments are verified and settled via PayAI. Base remains the default network.

- Network identifiers: `solana` (short) or `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (CAIP-2)
- Asset: Solana USDC mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`
- X402_SOLANA_PAY_TO must be the recipient wallet address that owns the USDC associated token account (ATA), not the ATA itself. The gateway advertises this wallet address as payTo, and the x402 client derives the wallet's USDC ATA as the transfer destination. Setting it to the ATA derives another token account, and payments sent there may be unrecoverable.

## Flow

1. Client calls a paid route without payment → `402` challenge  
   - Challenge `accepts[]` may list multiple networks (Base + Solana) when Solana is enabled
2. Agent picks a network and signs USDC authorization:
   - **Base**: EIP-3009 `transferWithAuthorization` → CDP facilitator
   - **Solana**: SPL Token authorization → PayAI facilitator
3. Agent retries with `X-PAYMENT` header  
4. Gateway routes to the appropriate facilitator based on the network in the payment
5. Facilitator verifies / settles; task proceeds; `payment_ref` recorded on the receipt  

A retry must resend the exact payment header from the first attempt, including the signature. Do not rebuild or re-sign it.

`/task-request`, `/v1/agents/register`, `/v1/agents/:agent_id/book/ingest`, and the board routes answer that resend with `409 payment_replayed` and do not run the handler again. `POST /v1/chat/completions`, `POST /v1/responses`, and `POST /a2a-message` return the original response bytes (same `task_id` and receipt) while this process still holds them: in memory only, for 120 seconds, and only up to 256 KiB. A stored copy can be dropped early under memory pressure, which gives `409`. The response and the model output are not written to disk. After a restart, or after that copy expires, a house payment that is still waiting on the anchor answers the 202 hold (or the holder can read a stored pending statement at `verify_url`). Other paid routes answer `409 payment_replayed`. Any other header is `409 payment_replayed` and does not include the wallet or the transaction.

A house payment that is accepted and waiting on the anchor answers **202** with `error.type` `pending_anchor`, `retryable: false`, and `Payment accepted. Receipt pending anchor. Do not pay again.` Do not start a new payment for that call. Resending that same signed payment header is the free retry. A new authorization with the same `Idempotency-Key` and the same body receives that same 202, including the same `pending_id`, for 24 hours and does not settle again, when the first response was that 202. When the first response was a pending-statement 200, the new authorization is the handle 409 described below. After a settled payment, `503 intake_not_booked` (`paid: true`), `503 intake_unavailable`, `503 inference_failed` when `payment_ref` is set, and `409 refund_owed`, `not_settled`, or `payment_replayed` set `retryable` false and `x-should-retry: false`. `intake_not_booked` says `Payment collected; the receipt is not ready yet. Resending the same payment header may return it for a short time and never charges again. Do not pay again.` `inference_failed` after the transfer says `Payment collected; refund owed. Do not pay again.` Send `Idempotency-Key` (`X-Idempotency-Key` or `idempotency_key` in the JSON body) on the paid chat call. The first non-empty of those three is the key. An empty value is skipped, so an empty `Idempotency-Key` does not hide a valid `X-Idempotency-Key`. A supplied key that is not a string of 1 to 200 printable ASCII characters (0x21-0x7e), including a JSON number, is `400 invalid_idempotency_key` before the 402 and is not settled. An absent key stays unguarded. The slot is written and fsynced before facilitator settle and is scoped to the payer, so a different payer learns nothing. Each payer holds at most 16 keys; the store holds at most 256. A pre-verify refusal does not create a slot. For 120 seconds a retry with that same key and the same body returns the stored failure and does not settle again, including when the retry signs a new authorization. The 202 above stays for the full 24 hours. A different body or route with the same key is `409 idempotency_conflict` and does not settle. If the process dies before the outcome is recorded, or the 120 second copy of a non-hold failure has expired, the retry is `409 payment_outcome_held` (`Payment may already have moved. Do not pay again.`) and still does not settle. That wording is for a slot whose outcome was never filled. It does not mean a refund row was written, and it does not by itself mean no refund row exists. The crash case carries `authorization_nonce` and `network` and no payer address. On Base, look up the USDC event `AuthorizationUsed(authorizer, nonce)` for that nonce. The log names the payer and the transaction without a call to this API. An unused nonce is not on chain. Slots reload from `services/gateway/data/paid-idempotency.json` (mode 0600, directory 0700) after a restart, except while test switches are on. `CHIT_PAID_IDEMPOTENCY_FILE` chooses the file. A corrupt journal is renamed aside and keyed settles are refused until that aside is removed. A tombstone expires after 24 hours. A completed 200 does not keep the completion. A pending-statement 200 keeps a three-field handle on the same slot: `pending_id`, `verify_url`, and `payment_ref`. A new authorization with the same key is then `409 payment_outcome_held` for 24 hours, with that handle and a live state word (`pending_anchor`, `anchor_overdue`, `refund_owed`, `reorged`, or `released`). The message says the payment was already received for this key, not to pay again, and that this response is not the completion. Fetch the statement from verify_url with the original payment header. A new authorization cannot read the statement. The same payment header can still return the completion. That body does not include the completion, the statement, or a payer address. A stored 202 does not change its `state` to `released`. While the flag is off, a keyed replay keeps the stored `pending_anchor` word. The 17th keyed call from one wallet, or the 257th across wallets, is `503 idempotency_unavailable` before settle. While the flag is on, the message names 16 or 256 and says a slot frees 24 hours after the oldest call started, and that this call was not charged. While the flag is off, the message stays `Idempotency store is full. Do not pay again for a key that already settled.`

If the first attempt is still writing the response, the resend waits up to 60 seconds, then `402 payment_in_flight` with `Retry-After`. Resend the same header.

EVM payments must carry a complete EIP-3009 authorization: `from`, `to`, `value`, `validBefore`, a bytes32 `nonce`, and a signature. A header missing any of them is refused with `402 settle_unconfirmed` before the facilitator runs, so no funds move. Permit2 and other transfer methods are refused with `402 payment_scheme_unsupported`; sign an EIP-3009 `transferWithAuthorization` instead.

If that first attempt is pending or fails confirmation, the challenge stays `settle_unconfirmed` until reconcile runs. The client does not get a new challenge for that nonce, and a retry does not settle a second time.

Payment binding into the SP1 proof is flag-gated (`X402_PROOF_BINDING`); in-proof field activates on SP1 guest v2.

## CDP Bazaar Discovery Listing

The gateway's 402 challenge includes the [x402 Bazaar extension](https://docs.x402.org/extensions/bazaar.md) for CDP discovery cataloging. Once a payment settles through the CDP facilitator, XFuel becomes searchable at:

```
GET https://api.cdp.coinbase.com/platform/v2/x402/discovery/search?query=xfuel
```

### How Bazaar Cataloging Works

Cataloging requires:

1. **Public HTTPS resource returns 402 (not 401)**  
   CDP re-fetches `POST`/`GET https://api.chit402.com/task-request` **without** an API key after settle. Auth must not run before the challenge. The key is required for fulfillment only.

2. **x402 v2 PaymentRequired** on that 402 (and `GET /.well-known/x402`):
   - `x402Version: 2`
   - Top-level `resource: { url, description, mimeType, serviceName, tags, iconUrl }`
   - `accepts[0]`: `network: eip155:8453`, `asset` = Base USDC address, `amount` (atomic), `maxTimeoutSeconds`, `extra: { name, version }`
   - Top-level `extensions.bazaar` with `info.input` = `{ type, method, bodyType, body }` + Draft 2020-12 `schema`
   - `PAYMENT-REQUIRED` response header (base64 of the same JSON)

3. **Settle body carries `paymentPayload.resource` + echoed bazaar**  
   The gateway attaches both from the bound challenge on `/verify` and `/settle`.

4. **One successful CDP settle**, then expect `bazaarStatus=success` (or `processing` then a catalog hit within ~15 min).

### Validate before paying

```bash
curl -sS -X POST https://api.cdp.coinbase.com/platform/v2/x402/validate \
  -H 'Content-Type: application/json' \
  -d '{"resource":"https://api.chit402.com/task-request","method":"POST"}'
```

Want `valid: true` and `simulation.outcome: "accepted"`. Do not pay until that lands.

### Manual Listing Trigger (Post-Deploy)

After deploying, confirm validate is green, then one ~$0.01 paid request (API key + payer):

```bash
# Prerequisites: XFUEL_PAYER_PRIVATE_KEY / DEPLOYER_PRIVATE_KEY set
cd packages/sdk
XFUEL_API_URL=https://api.chit402.com XFUEL_API_KEY=xfuel-demo XFUEL_AMOUNT=10000 \
  npx tsx examples/flagship-demo.ts
```

### Verify Listing

```bash
curl "https://api.cdp.coinbase.com/platform/v2/x402/discovery/search?query=xfuel"
curl "https://api.cdp.coinbase.com/platform/v2/x402/discovery/merchant?payTo=<X402_PAY_TO>"
```

Expected: XFuel with `resource: "https://api.chit402.com/task-request"`.

### Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| validate `returns_402` fails with 401 | Auth before x402 | Public challenge path; key only for fulfillment |
| validate wants v2 fields | Still advertising v1 | `eip155:8453`, `amount`, top-level `resource` + `extensions` |
| Not listed after settle | Settle lacked `resource` | Facilitator echo from bound challenge |
| `bazaarStatus=processing` forever | CDP indexer lag / probe 401 | Fix public 402 first; do not re-pay until validate is green |
| Rejected | Schema violation | Logs: `EXTENSION-RESPONSES` `bazaar.rejectedReason` |

Inspect the live 402 without paying:

```bash
curl -sS -D - -X POST https://api.chit402.com/task-request \
  -H 'Content-Type: application/json' \
  -d '{}'
# Expect HTTP 402 + PAYMENT-REQUIRED header (no X-API-Key)
```

## x402scan listing

x402scan ignores `GET /.well-known/x402`. After deploy, register the origin at
[x402scan.com/resources/register](https://www.x402scan.com/resources/register)
with origin `api.chit402.com`. The scanner fetches `GET /openapi.json` and probes
`POST /v1/chat/completions` (must 402 on `{}` before body validation).

```bash
curl -sS https://api.chit402.com/openapi.json | jq '.paths | keys'
# ["/v1/chat/completions", "/task-request"]

curl -sS -D - -X POST https://api.chit402.com/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{}'
# Expect HTTP 402 + PAYMENT-REQUIRED (amount "10000"). Public demo keys do not skip payment.
```

OpenAPI `x-payment-info.price.amount` is decimal USD (`"0.01"`). Runtime 402
`accepts[].amount` stays atomic USDC (`"10000"`). Do not swap those encodings.
Do not make `/task-request` the public door.

## Related

- [M2M_API.md](./M2M_API.md)
- [ADR 0001](./adr/0001-usdc-revenue-and-router-verifier-positioning.md)
- Agent payer notes: `packages/agent-skills/_shared/reference/payments-x402.md`
