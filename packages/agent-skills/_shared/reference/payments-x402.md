# Payments: USDC via x402 (default) + TFUEL (secondary)

XFuel's default, recommended payment rail is **USDC via x402**. Two networks are
supported: **Base mainnet** (default, CDP facilitator) and **Solana mainnet**
(PayAI facilitator). The 402 challenge advertises both networks when Solana is
enabled; your wallet picks the network. **TFUEL/TDROP on Theta remains fully
supported** as a secondary rail for Theta-native flows. Every payment-bearing
skill accepts a `payment` object; when omitted, the server default
(`X402_DEFAULT_RAIL`) applies.

## The `payment` parameter

```jsonc
{
  "rail": "usdc",              // "usdc" (default) | "tfuel"
  "asset": "USDC",             // usdc only
  "network": "base",           // usdc only: "base" (mainnet, default) | "base-sepolia" | "solana"
                               // Base uses CDP facilitator; Solana uses PayAI facilitator.
                               // Take this from the 402 challenge rather than hardcoding.
  "maxAmount": "50000"         // smallest unit: USDC = 6dp (50000 = $0.05), TFUEL = wei
}
```

## Pricing preview — `POST /task-quote`

Before paying, an agent can price a task per rail (no side effects):

```
POST /task-quote { model_id?, amount? }
→ { recommended:"usdc", default_rail, rails:{ usdc:{ amount, asset, network, pay_to, decimals, enabled }, tfuel:{ amount } } }
```

## USDC/x402 handshake (agent side)

```
1. POST /task-request { ..., payment: { rail: "usdc", network: "base", maxAmount } }
2. ← 402 Payment Required + body.accepts[] (may contain multiple networks: Base + Solana)
   Each entry: { scheme:"exact", network, asset, maxAmountRequired, payTo, extra:{ nonce, expiresAt } }
3. Agent-side payer picks a network from accepts[] and signs USDC authorization:
   - Base: EIP-3009 transferWithAuthorization (CDP facilitator)
   - Solana: SPL Token transfer authorization (PayAI facilitator)
4. Retry POST /task-request with headers  X-PAYMENT: <blob>  and  X-PAYMENT-NONCE: <extra.nonce>
   (the nonce may instead be embedded as a `nonce` field inside a JSON / base64-JSON X-PAYMENT blob)
5. Server verifies + settles via the appropriate facilitator (CDP for Base, PayAI for Solana)
   Binds nonce/amount, rejects replays → { task_id, payment_rail:"usdc", payment_ref }
6. Poll /task-status or await the TaskSettled webhook → both expose { payment_rail, payment_ref }
```

The server echoes `payment_rail` + `payment_ref` on the 202 `/task-request` response,
in `GET /task-status`, and in the `TaskSettled` webhook payload.

**Payer model:** the payer is **agent-side and pluggable** — the SDK/skill never
holds private keys. Provide a payer that, given the `accepts[]` challenge, returns
the `X-PAYMENT` header value.

## SDK client flow (recommended)

The `xfuel-sdk` runs the whole handshake for you — pass an `X402Payer` and it
submits, catches the 402, pays, and retries in one call:

```js
import { XFuelClient, createMockPayer, createSignerPayer } from 'xfuel-sdk';

const client = new XFuelClient({ baseUrl, apiKey });

// Dev/CI — works against the mock facilitator; does NOT move real funds.
const task = await client.submitInference('xfuel/auto', '0xAddr', '1000000', {
  payment: { rail: 'usdc', network: 'base', maxAmount: '50000' }, // Base mainnet is LIVE
  payer: createMockPayer(),
});

// Production — sign USDC EIP-3009 transferWithAuthorization on Base with your wallet.
// createEip3009Payer is in the /onchain entry (needs `ethers`); the key stays in the
// signer, and the SDK envelopes the signed authorization into X-PAYMENT.
import { Wallet } from 'ethers';
import { createEip3009Payer } from 'xfuel-sdk/onchain';
const payer = createEip3009Payer(new Wallet(process.env.XFUEL_PAYER_PK));
await client.submitTaskWithPayment({ /* task params */, payment: { rail: 'usdc' } }, payer);
```

- `submitTaskWithPayment(params, payer)` — generic; runs the 402 loop.
- `submitInference(model, sender, amount, { payment, payer })` — inference shorthand.
- Omit `payer` (or use `{ rail: 'tfuel' }`) to settle via TFUEL. If the server settles
  without a 402 (TFUEL rail), the payer is never called.
- Payers: `createMockPayer()` (dev/CI, `xfuel-sdk`), `createEip3009Payer(signer)`
  (Base USDC, `xfuel-sdk/onchain`), `createSignerPayer(signFn)` (generic). Also
  `selectAccept(challenge)`.
- **Runnable example:** `packages/sdk/examples/pay-with-usdc.ts` (`npx tsx examples/pay-with-usdc.ts`).

The EIP-3009 `authorization` blob delivered to the facilitator is
`{ type:'eip3009-transferWithAuthorization', domain, message, signature }` where
`message = { from, to, value, validAfter, validBefore, nonce }` — the facilitator
submits it via `USDC.transferWithAuthorization(...)`.

## TFUEL (secondary)

```jsonc
"payment": { "rail": "tfuel", "maxAmount": "1000000000000000000" }  // 1 TFUEL in wei
```

No 402 handshake — the existing amount-in-wei M2M flow settles on Theta (361/365).

## Settlement model (token-light, ADR 0001)

- The protocol USDC fee lands at **one Base address** (`X402_PAY_TO` / Splits) —
  off the hot path. There is **no** synchronous per-fee 30/30/25/15 split; bucket
  fan-out (if any) is downstream, governance-adjustable treasury policy on Base.
  The legacy `CoreRevenueSplitter` (native TFUEL, 30/30/25/15) is **deprecated**
  from the fee path. TFUEL payments still settle directly on Theta.

## Replay & binding

Each 402 challenge carries a `nonce` bound to `{ amount, asset, network, payTo,
resource }` with a TTL (`X402_CHALLENGE_TTL_MS`). Verify enforces expiry + amount
binding; settle marks the nonce spent. Settlement requirements come from that
server-issued challenge.

Resend the **exact** payment header bytes from the first attempt: the full
authorization, including the signature. Do not rebuild or re-sign that header.

`/task-request`, `/v1/agents/register`, `/v1/agents/:agent_id/book/ingest`, and
the board routes do not keep a response. An exact resend is
`409 payment_replayed`. The handler does not run again. Start a new challenge
for a new attempt.

`POST /v1/chat/completions`, `POST /v1/responses`, and `POST /a2a-message` keep
the original response in memory only, for 120 seconds, and only when it is at
most 256 KiB. A stored copy can be dropped early under memory pressure, which gives `409`. An exact resend inside that window returns those bytes: the same
`task_id`, the same receipt, and the same signature. The gateway does not run
the handler again and does not settle a second time. It does not write the
response or the model output to disk. After a restart, or after that copy
expires, the same header is `409 payment_replayed`.

A missing header, a garbage header, or a new authorization that only copies the
payer address is `409 payment_replayed`. That refusal does not include the
wallet or the transaction.

If the first attempt is still writing the response, the resend waits up to 60
seconds. When that wait expires the status is `402 payment_in_flight` with
`Retry-After`. Resend the same header. Do not sign a second authorization for
that challenge.

On `challenge_required` or `challenge_mismatch`, fetch a fresh 402 once, re-sign, and retry. On `payment_in_flight`, wait for `Retry-After` and resend the **same** payment. Do not sign a new authorization for an in-flight challenge. `submitTaskWithPayment` throws on a second 402; automatic retry is a separate SDK change.

EVM payments must carry a complete EIP-3009 authorization: `from`, `to`, `value`, `validBefore`, a bytes32 `nonce`, and a signature. A header missing any of them is refused with `402 settle_unconfirmed` before the facilitator runs, so no funds move. Permit2 and other transfer methods are refused with `402 payment_scheme_unsupported`; sign an EIP-3009 `transferWithAuthorization` instead.

If the first attempt is pending or fails confirmation, the challenge stays
`settle_unconfirmed` until reconcile runs. Retrying that challenge does not
open a new 402 and does not settle again. Wait for reconcile; do not sign a
second payment for the same attempt.

## Proof binding (Phase 2, flag-gated)

`X402_PROOF_BINDING` (enabled on the live testnet) binds the settlement `payment_ref`
into the SP1 proof so it attests **payment + computation**. When enabled for a USDC task,
`/task-status` and `/prove-result` return a `payment_binding` object
(`{ version, rail, commitment, payment_ref_hash, amount, in_proof }`), also exposed
as the SDK `PaymentBinding` type. The `commitment` mirrors
`SP1ProofHooks.computePaymentCommitment` (parity-tested). `in_proof` is `false`
until the SP1 guest commits the v2 public-values layout (new `programVKey`); until
then it's server-attested settlement metadata. See `public-values.md` (v2 layout)
and `docs/X402_ADAPTER.md`.

## Flags & fallback (server)

| Flag | Meaning |
|------|---------|
| `X402_ENABLED` | Master switch. Live testnet runs `true`. |
| `X402_FACILITATOR_PROVIDER` | Facilitator backend. Live: **`cdp`** (Coinbase CDP, Base mainnet). `x402` (public `x402.org/facilitator`, no API key) is the Sepolia/rollback path; `zan` is optional. |
| `X402_NETWORK` | Payment network. Live: `base` (mainnet). `base-sepolia` is the rollback. |
| `X402_DEFAULT_RAIL` | `usdc` (default on Base; ADR 0002). |
| `X402_FALLBACK_TFUEL` | If `usdc` requested but facilitator unavailable: `true` → fall back to TFUEL; `false` → `503`. |
| `ZAN_X402_GATEWAY_URL` / `ZAN_X402_API_KEY` | Optional ZAN facilitator (only when `X402_FACILITATOR_PROVIDER=zan`). |
| `X402_PAY_TO` / `X402_ASSET` | Base treasury + asset defaults. |
| `X402_SOLANA_ENABLED` | Enable Solana as a second payment network (PayAI facilitator). |
| `X402_SOLANA_PAY_TO` | Recipient wallet address that owns the USDC ATA, not the ATA itself. Required when Solana is enabled. |
| `X402_SOLANA_FACILITATOR_URL` | PayAI facilitator URL. Default: `https://facilitator.payai.network`. |
| `X402_SOLANA_NETWORK` | Solana network. Default: `solana` (mainnet). |

**Status — LIVE on Base mainnet:** the server-side 402 handshake on `POST /task-request`
is enabled on the hosted endpoint (`X402_ENABLED=true`, `X402_FACILITATOR_PROVIDER=cdp`
against the Coinbase CDP facilitator, `X402_NETWORK=base`, `X402_PROOF_BINDING=true`).
An unpaid `usdc` request returns a bound 402 challenge; a retry with a valid
`X-PAYMENT` (+ nonce) is verified and settled, and `payment_rail="usdc"` +
`payment_ref` are attached to the task. The host is `api.chit402.com` (public beta); the
money is real — see `../../../../docs/DEPLOYMENT.md`. Base Sepolia is the rollback path. ZAN is
optional, not required, and not a blocker. Always trust the `payment_rail` field in the
status response.

**Solana (optional):** when `X402_SOLANA_ENABLED=true` and `X402_SOLANA_PAY_TO` is set,
the 402 challenge includes a second `accepts` entry for Solana USDC. Solana payments are
verified and settled via PayAI (`https://facilitator.payai.network`). Base remains the
default; Solana is an optional second rail for Solana-native agents.

For local/CI, run the mock facilitator (`services/gateway/src/x402-mock-facilitator.js`);
the full loop is covered by `services/gateway/test/x402-server.test.mjs`. See
[`../../../../docs/DEPLOYMENT.md`](../../../../docs/DEPLOYMENT.md) for as-deployed config.
