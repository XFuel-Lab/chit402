# xfuel-sdk

TypeScript / JavaScript client for the Chit402 M2M API.

npm: `xfuel-sdk` · License: Apache-2.0  
Docs: https://chit402.com · API: https://api.chit402.com

Public beta. **Payments are real USDC on Base mainnet** via Coinbase x402. Do not point a real wallet at it unless you mean to pay.

## Install

```
npm install xfuel-sdk
```

Use a **named** import. The package is CommonJS; a default `import XFuelClient from 'xfuel-sdk'` is not a constructor under native ESM.

```ts
import { XFuelClient } from 'xfuel-sdk';
```

On-chain helpers (ethers peer): `import { verifyProof } from 'xfuel-sdk/onchain'`.

HMAC receipt check does **not** need ethers: `import { verifyReceiptSignature } from 'xfuel-sdk'`. That is operator tamper-evidence (shared `RECEIPT_SIGNING_SECRET`), not a third-party settlement proof.

`renderPendingStatement` turns a body that carries `chit402_pending` into a PENDING line: a signed promise, still awaiting an anchor. `renderPaymentOutcomeHeld` is the 409 handle sentence. Neither one is a receipt check.

Examples live in the [repo](https://github.com/XFuel-Lab/xfuel-protocol/tree/main/packages/sdk/examples), not the npm tarball.

## First hour — no wallet

The free path is `/v1` chat completions. Swap `baseURL` on any chat-completions client, or:

```ts
import { XFuelClient } from 'xfuel-sdk';

const client = new XFuelClient(); // hosted api — pay 402 via x402 or set apiKey

const chat = await client.chatCompletions({
  model: 'xfuel/auto',
  messages: [{ role: 'user', content: 'Say hello in five words.' }],
});
console.log(chat.choices[0].message.content);
console.log(chat.xfuel?.verify_url); // signed receipt — no USDC moved
```

A collected call returns the book session in the `x-xfuel-book-session` response header, not in the receipt body. The header is not CORS-exposed. Browsers get a session via register or rotate.

`xfuel/auto` picks a live chat model. `await client.listModels()` lists the rest.

## Paid USDC (`/task-request`)

`submitInference` / `submitTask` hit the paid rail. Without a real x402 payer the host returns **402**. `createMockPayer()` is for a **local mock facilitator only** — Coinbase x402 on the hosted demo rejects it (`payment_payload_invalid`).

To move real funds: `createEip3009Payer(wallet)` from `xfuel-sdk/onchain`. That spends mainnet USDC.

A 402 from `submitTask` is an `XFuelApiError` with `error.challenge.accepts` (the x402 handshake). Or use `submitTaskWithPayment`.

EVM payments must carry a complete EIP-3009 authorization: `from`, `to`, `value`, `validBefore`, a bytes32 `nonce`, and a signature. A header missing any of them is refused with `402 settle_unconfirmed` before the facilitator runs, so no funds move. Permit2 and other transfer methods are refused with `402 payment_scheme_unsupported`; sign an EIP-3009 `transferWithAuthorization` instead.

On `challenge_required` or `challenge_mismatch`, fetch a fresh 402 once, re-sign, and retry. On `payment_in_flight`, wait for `Retry-After` and resend the **same** payment. `submitTaskWithPayment` throws on a second 402; automatic retry is a separate change.

Production: pass `{ baseUrl, apiKey }`. As-deployed: [../../docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md).

## Proofs

Settlement proofs attest fees / payment binding / output commitment — not black-box model correctness. Unmetered `/v1` receipts have no Base explorer ref. Use `getProof` + `XFuelOnChain.verifyProof` / `verifyPaymentBinding` on a historical paid task that actually proved. The Tier-2 settlement proof add-on is not currently offered.

## Docs

- [Design partner onboarding](../../docs/CHAT_COMPLETIONS_GATEWAY.md)
- [docs/M2M_API.md](../../docs/M2M_API.md)
- [docs/X402_ADAPTER.md](../../docs/X402_ADAPTER.md)
- [Agent playbook](../agent-skills/AGENT_PLAYBOOK.md)
