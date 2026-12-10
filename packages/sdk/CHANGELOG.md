# Changelog: xfuel-sdk

All notable changes to the Chit402 SDK are documented here. This project adheres to
[Semantic Versioning](https://semver.org/).

## 0.6.1

### Added
- `renderPendingStatement` shows a body that carries `chit402_pending` as a signed promise that is still awaiting an anchor, with the unsigned copies of `pending_id`, the deadline, and `verify_url`. `renderPaymentOutcomeHeld` is the 409 `payment_outcome_held` sentence: the payment was received, the completion cannot be resent, do not pay again, and fetch the statement from `verify_url` with the original payment header. `submitTaskWithPayment` uses that sentence before the generic pending hold. Unsigned copies also drop bidi overrides and isolates, and U+200B through U+200F, U+061C, and U+FEFF. Not published.

### Changed
- Version bump so `xfuel-mcp` can depend on `xfuel-sdk` ^0.6.1. The package already published as `xfuel-sdk` 0.6.0 is a different build and is not this release. `DEFAULT_BASE_URL` stays `https://api.chit402.com`. The MCP server does not read that constant. Publish this before `xfuel-mcp` 0.6.0. Not published from this change.

## Unreleased: mock payer address

### Fixed
- `createMockPayer()` without `from` now signs as `0x4d6f636b50617965720000000000000000000000`, a 20-byte address, instead of `'0xMockPayer'`. Gateways refuse a `from` that is not an address before the facilitator, so keyless examples against a local gateway were refused with `settle_unconfirmed`. Still local-mock only. Not published yet.

## Unreleased — default host

### Changed
- `DEFAULT_BASE_URL` is `https://api.chit402.com`. Republish `xfuel-sdk` (and the `chit402-sdk` alias) for npm installs to pick this up.

## Unreleased — receipt payload v8

### Changed
- **`canonicalReceiptPayload`** branches on payload version. Version 8 signs
  `payment.settled_amount` and `payment.accounting.internal_breakdown`
  (route margin from live pricing, receipt floor, provider COGS) instead of
  `net_amount`, `fee_amount`, and `protocol_fee_bps`. The settled amount is the
  on-chain USDC transfer to the payee. The breakdown is internal accounting
  inside that amount, not a fee deducted on chain.
- Versions **≤ 7** keep the previous HMAC field list, so existing signatures
  still verify. Do not re-sign them.
- **`Receipt`**, **`TaskRequestResponse`**, **`TaskStatusResponse`**, and
  **`ProofResponse.fee`** include optional `settled_amount` and `accounting`.
  `fee_amount`, `net_amount`, and `fee_bps` stay optional for the legacy TFUEL
  rail and for payload ≤ 7 receipts.

## 0.6.0 — ES256/JWKS receipt verification + Chit402 public cutover

### Added
- **`verifyReceiptEcdsa`** — ES256 ECDSA signature verification for receipt issuer signatures.
  Verify a receipt's `issuer_signature` against a JWK public key without a shared secret.
- **`verifyReceiptEcdsaWithJwks`** — Verify a receipt against a JWKS (JSON Web Key Set),
  automatically finding the matching key by `kid`.
- **`Es256Jwk` / `Jwks` types** — TypeScript interfaces for ES256 JWK and JWKS structures.
- **`ReceiptEcdsaCheck` type** — Return type for ECDSA verification results.

### Changed
- **Chit402 branding** — Package description and README now reference Chit402.
  Package name remains `xfuel-sdk` for compatibility.
- **API endpoints** — Docs now reference https://api.chit402.com (alias: https://api.xfuel.app).

## 0.5.5 — Default host is `api.xfuel.app`

### Changed
- `DEFAULT_BASE_URL` is `https://api.xfuel.app` (same Lightsail process as the old `api-testnet` name).

## 0.5.4 — First-hour path is `/v1`; ESM default import; honest 402

### Added
- **`chatCompletions`** — free OpenAI-compatible submit (`POST /v1/chat/completions`).
- **`verifyReceiptSignature` / `canonicalReceiptPayload`** on the main entry (node:crypto). `xfuel-sdk/onchain` still re-exports them.

### Fixed
- Native ESM `import XFuelClient from 'xfuel-sdk'` is now the constructor (`index.mjs` / `index.cjs` wrappers). Named `{ XFuelClient }` still works.
- `XFuelApiError` on a 402 keeps `challenge.accepts` so `submitTask` can complete the handshake.

### Changed
- README leads with `/v1` and named imports. `createMockPayer` is documented as local-only; the hosted host is Coinbase x402 on Base mainnet.
- Types cover live `/health`, `/task-quote`, `getReceipt`, and `getMyStats`.

## 0.5.3 — Quote fields + receipt signed payload v3

Do not publish until the live gateway is on the same commit. `verifyReceiptSignature`
against a v2 receipt (or a v2 SDK against a v3 receipt) will fail.

### Changed
- **`quoteTask`** — sends `messages`, `max_tokens`, `tools`, and `proof_tier` so the
  forecast matches the request you will submit. `model_id` + `amount` alone still
  work; omitted `max_tokens` is the gateway default (500), not zero.
- **`canonicalReceiptPayload` / `verifyReceiptSignature`** — HMAC field set now
  includes `payment.gross_amount`, `payment.protocol_fee_bps`, `payment.platform_fee`,
  `payment.platform_fee_bps`, and `provider_cogs.actual` (payload version 3), matching
  the gateway. Signatures produced by older SDKs / gateways will not verify against
  this set and vice versa. Same class of break as 0.5.2's `route.provider` bump.

## 0.5.2 — Receipt signed payload v2 (`route.provider`)

### Changed
- **`canonicalReceiptPayload` / `verifyReceiptSignature`** — HMAC field set now includes
  `route.provider` (payload version 2), matching the gateway. Signatures produced by
  older SDKs / gateways will not verify against this set and vice versa. Required
  republish when the gateway ships receipt schema `xfuel.receipt.v3`.

## 0.5.1 — Security: axios advisories cleared

No API changes. Publish so installs stop resolving a vulnerable `axios`.

### Security
- **`axios` `^1.14.0` → `^1.19.0`** — clears the high-severity advisories that
  `npm audit` reported against every `npm install xfuel-sdk`, including SSRF via
  `NO_PROXY` bypass, prototype-pollution gadgets enabling credential injection and
  request hijacking, and `Proxy-Authorization` leakage across redirects.
  `npm audit` on this package now reports no high findings in the runtime tree.

### Changed
- Build moved to `module`/`moduleResolution` `node16`, so the compiler validates the
  published `exports` map. Emitted output is unchanged CommonJS.
- Examples typecheck as ESM (`module: esnext`), matching how `tsx` actually runs them.
- Dev tooling: jest 29 → 30, `@types/jest` 30, `ts-jest` 29.4.12.
  TypeScript stays on 5.9 — ts-jest does not yet support the TypeScript 7 native
  compiler, which no longer exposes the JS compiler API ts-jest relies on.

## 0.5.0 — Live hub catalog + buyer stats (design-partner readiness)

Additive and backward-compatible, but a **required publish**: `getMyStats` and the
live-catalog model ids exist only in this repo, so `xfuel-mcp` cannot build against
0.4.0.

### Added
- **`getMyStats()`** — buyer-scoped usage (`GET /stats/me`): your paid tasks and USDC
  fees only. Referenced by `xfuel-mcp`'s `get_my_stats` tool and the design-partner
  onboarding flow.
- **`X402Network` type** — exported union (`base` | `base-sepolia` | `solana`) now shared
  by `PaymentParams.network` and `TaskQuoteResponse.rails.usdc.network`, so
  `quote.rails.usdc.network` can be passed straight into `payment.network` without a
  cast in strict TypeScript.

### Changed
- **Examples default to `xfuel/auto`** — resolves to the best live chat model in the hub
  catalog instead of the retired `llama-3-70b`, which the gateway now rejects with
  `model_retired`. Concrete ids (e.g. `theta/glm_5_2`) come from `listModels()`.
- **Examples take the settlement network from the quote** rather than hardcoding
  `base-sepolia`; the hosted endpoint settles USDC on **Base mainnet**.
- **`quickstart` and `private-spend-budget` now pass a `payer`** — both previously hit a
  402 against the hosted endpoint (`private-spend-budget` built a payer but never
  passed it).

## 0.4.0 — Verified Inference (Tier-3): tiered trust engine (TEE + spot-check + staking)

Additive, backward-compatible. All new surface lives in `xfuel-sdk/onchain`.

### Changed (Base settlement home — ADR 0002)
- **`submitInference` defaults** — `chain_id: base` and `payment: { rail: 'usdc' }` when omitted (TFUEL is explicit/legacy only).
- **Examples** — `quickstart`, `pay-with-usdc`, `pay-prove-verify`, `flagship-demo` use Base + USDC; display fallbacks no longer imply TFUEL.
- **Types** — `PaymentParams.network` includes `base-sepolia`; status JSDoc no longer claims TFUEL as default rail.
- **package metadata** — keywords prefer `usdc` / `x402` / `base`; homepage path `packages/sdk`.

### Added
- **Tier selection mirror** (Phase 4) — predict a task's assurance tier before submitting:
  - `selectTier(task, policy)` + `normalizeRequestedTier(...)`, a faithful mirror of the gateway
    `tier-policy.js` (value-at-risk floor; a `proof_tier` request can *raise* but not lower the
    tier; unavailable mechanisms degrade with a reason). New `TIER_ORDER`, `TierPolicy`,
    `TierSelection`, `Tier`, `Mechanism` types.
- **ProviderStaking** helpers (T3b economics):
  - `XFuelOnChain` reads: `getProviderStake`, `getProviderStatus` (stake / active / slashCount /
    minStake / pending unbonding), plus `encodeStake`, `encodeRequestUnstake`, `encodeWithdrawStake`
    calldata builders. New `providerStakingAddress` option + `PROVIDER_STAKING_ABI`.

## 0.3.0 — Verified Inference (Tier-3): PoMA + PBR + ERC-8004 helpers

Additive, backward-compatible. All new surface lives in `xfuel-sdk/onchain`.

### Added
- **ERC-8004 Validation Registry** helpers (moat #2):
  - `receiptToValidationVerdict(receipt, { requestHash, agentId })` — map a receipt to an
    ERC-8004 verdict (score 0..100 + tag + evidence), byte-identical to the gateway.
  - `encodeValidationResponse` / `encodeSubmitValidation` calldata builders + the
    `ERC8004_VALIDATION_REGISTRY_ABI` / `XFUEL_VALIDATION_ADAPTER_ABI`.
  - `XFuelOnChain` reads: `getValidationStatus`, `getValidationSummary`, `getAgentValidations`,
    `validationProvenance`, plus `erc8004RegistryAddress` / `xfuelValidationAdapterAddress` options.
- **PoMA — Proof of Model Authenticity** helpers (anti-downgrade):
  - `modelIdFromSlug(slug)`, `shardLeaf(buf)`, `keccakMerkleRoot(leaves)`,
    `computeModelCommitment({ shards, slug })` — compute a model commitment client-side,
    byte-identical to the gateway and `ModelRegistry.sol` (parity-tested).
  - `XFuelOnChain` reads: `latestModelVersion`, `getModel`, `getLatestModel`,
    `verifyModelCommitment`, `lookupModelCommitment`, and the `encodeRegisterModel` calldata
    builder. New `modelRegistryAddress` option + `MODEL_REGISTRY_ABI`, `ModelInfo`,
    `COMMITMENT_SCHEMES`.
- **PBR — Payment-Bound Receipt** helpers:
  - `computeInferenceBinding({ paymentRef, taskId, rail, amount, modelCommitment, outputHash })` —
    re-derive the payment-bound commitment (payment + model authenticity + output), mirroring
    `SP1ProofHooks.computeInferenceBindingCommitment` and the gateway.
  - `canonicalReceiptPayload(receipt)` + `verifyReceiptSignature(receipt, secret)` — verify a
    receipt's Tier-1 HMAC signature (tamper-evidence over the payment-bound tuple).

### Notes
- No breaking changes to `xfuel-sdk` or existing `xfuel-sdk/onchain` exports.
- `ethers` v6 remains a peer dependency for `xfuel-sdk/onchain`.

## 0.2.0

- On-chain module (`xfuel-sdk/onchain`): calldata builders + reads (A2A, ZK verifier,
  governance), `verifyProof`, `verifyPaymentBinding`, and the USDC EIP-3009 x402 payer.
