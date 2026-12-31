# chit402-verify

Offline verification for Chit402 receipts: verify payment binding and output commitment without calling the API.

npm: `chit402-verify` · License: Apache-2.0 · Docs: https://chit402.com

`@xfuel/verify` 0.4.1 is an alias pinned to exactly this version. The `xfuel-verify` command stays.

## Installation

```bash
npm install chit402-verify
```

## Usage

### Library

```typescript
import { verifyReceipt, verifyBinding, verifyNullifier } from '@xfuel/verify';

// Verify a receipt offline (binding only, no network)
const receipt = { /* Chit402 receipt JSON */ };
const result = verifyBinding(receipt);
console.log(result.matches); // true if binding verified

// Signature, binding and signed claims. `overall` follows `verdict.exit_code`.
const fullResult = await verifyReceipt(receipt);
console.log(fullResult.overall); // 'partial' (exit 2) | 'failed' (exit 1); 'verified' only at exit 0
console.log(fullResult.verdict); // { result, exit_code: 0 | 1 | 2, reason, checks }
console.log(fullResult.receipt_lane.freeze); // unsigned; does not change overall

// The same verdict the CLI prints, including the log, anchor and payer checks.
import { checkReceiptInput } from 'chit402-verify/check-input';
const { verdict } = await checkReceiptInput('xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15', { publicInput: true });
console.log(verdict.result, verdict.exit_code);
```

Since 0.4.11 the library is never more generous than the CLI. `overall` comes from the shared verdict: `verified` only at `verdict.exit_code` 0, `failed` at 1, `partial` at 2. `verifyReceipt` does not fetch the public log or the anchors, so those checks are `could_not_check` there and a receipt whose library checks all pass is `partial` (exit 2). Use `checkReceiptInput` for exit 0. A document without a trusted issuer signature is `partial` (`signed_receipt_unavailable`). Binding, nullifier and payer facts come only from verified signed claims. A detached legacy `issuer_signature.value` is trusted only under a kid pinned in issuer history (the bundled snapshot or a supplied history that extends it), never under a caller JWKS key alone. Follow-up reads (issuer history, JWKS, preimages, inclusion, tree head, epoch) refuse redirects; a refused redirect is could_not_check.

**`trustedKids` is a full trust root.** In `checkReceiptInput`, `verifyReceipt` and the other library calls, `trustedKids` replaces the production pin for everything the verifier trusts: the receipt signature, the issuer history, tree heads and fixed heads (on the inclusion and the absence path), the epoch record and, through the history, the anchor wallets. Leave it unset for the production pin. An empty list trusts nothing. Never build it from the receipt being checked (its `kid`, `issuer_jwk` or `jwks_uri`): a receipt that names its own trusted key proves nothing. The CLI never sets it.

### CLI

```bash
# History is always checked. With no file, a live snapshot must prefix-extend
# the copy shipped in this package, or that copy is used (as of 2026-10-14).
# The on-chain payer check runs as well. Exit 0 needs that check to pass.
npx chit402-verify receipt.json

# A receipt id, a share link, a check link, or a receipt URL all work.
npx chit402-verify chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304
npx chit402-verify https://www.chit402.com/r/chit-77976d36
npx chit402-verify "https://www.chit402.com/check?id=chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304"
npx chit402-verify https://api.chit402.com/receipt/chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304

# Offline history. Every other flag is removed.
npx chit402-verify receipt.json --issuer-history issuer-history.json

# Output as JSON
npx chit402-verify receipt.json --json

# From stdin
npx chit402-verify - < receipt.json

# Do not use the network. A check that needs it is not checked.
# An http or https URL or a receipt id is not read, and that run exits 2.
npx chit402-verify receipt.json --offline

# Sidecar-reported receipt. could_not_check, exit 2, reason sidecar_reported. Not a payment.
# Optional local digest check. Each file must be a regular file of at most 8 MiB.
# A missing outer output.hash is decided from the signed claims only. Version 10
# issuance copies may publish output.kind without that hash. Versions 6 through 9
# must carry the signed hash.
# A mismatch is exit 1. Nothing is fetched.
npx chit402-verify sidecar.json --offline --request-file request.bin --request-salt <64 hex> --response-file response.bin --response-salt <64 hex>

# Buyer acceptance rows are checked only when this flag is passed.
npx chit402-verify --acceptance-rows acceptance.json --offline
```

## What This Verifies

| Check | Requires Network? | Description |
|-------|-------------------|-------------|
| Payment binding | No | Recompute commitment from receipt fields |
| Issuer signature | No | ES256. The CLI trusts the pinned kid and issuer history. `--fetch-jwks` is not a CLI flag |
| Output hash | No | Hash is on the receipt |
| On-chain payer | Yes, always in the CLI | Base or Solana USDC transfer: payer, payee, asset, and amount. A mismatch is exit 1. An RPC that does not answer is exit 2 |
| Nullifier anchor | Yes | Query ZKVerifierSP1 contract |
| Tree head and inclusion | No | Head ES256 signature over size and root, then an index-and-size-bound inclusion proof |
| Anchored receipt root | Yes, when the log serves a head | The CLI fetches the inclusion and the head, then the Solana memo and the Base calldata. `--rpc` is not a CLI flag |
| Canonical preimage | No | A stored canonical object must match signed `payload_hash`. `--canonical-preimage` is not a CLI flag |
| Issuer history | Always. File, else a live prefix of the shipped snapshot, else the shipped snapshot | `iat` is inside the latest `not_before` and the earliest `not_after` for that kid. A changed `not_before` is `kid_status_regression` (exit 1). No covering key is exit 2 |

## Issuer Signature Verification (ES256)

Receipts include `issuer_signature.jws` (compact ES256 / P-256). The signature
counts only when the verifying key is trusted:

1. **JWKS by kid**: a key supplied to `verifyReceipt` as `jwks`, matched by `kid`.
   The CLI does not take `--jwks-file`.
2. **Pinned thumbprint**: the embedded `issuer_jwk` is used only when its
   RFC 7638 thumbprint equals a trusted kid. The default offline pin is the
   production kid `IvFpmC-vPhkY_v0vidsrWVT9uzlE5XWKZgAEOeJTq1Q`.

The CLI checks the tree head it fetches for the receipt. An embedded key still has to match the trusted-kid pin, or the kid has to be in a verified issuer-history entry. The head's signed `anchors.base.from` and `anchors.solana.fee_payer` must be on the anchor-wallet list. The chain sender and fee payer must be those wallets. `--version` prints `chit402-verify 0.4.6`. Flags other than `--issuer-history` and `--json` exit 1.

Anchor mode also checks a content-addressed issuer pin when the receipt or the head carries `issuer_key_pin`, or when you pass `--issuer-pin`. The pin is a 40-hex commit plus the SHA-256 of `docs/well-known/issuer-key.json`. A branch name is not fetched. A claimed pin requires `issuer_signature.jws` verified under that key. Unsigned envelope kids do not satisfy the check. The registration self-signature is checked when the file has one. A claimed era with no pin fails `ISSUER_PIN_DOWNGRADE`. Receipts that do not claim the era skip this check. The pin chain is Base Sepolia (`eip155:84532`). See [issuer-key-pin.md](../../docs/product/issuer-key-pin.md).

`issuer_jwk` on the receipt is not a trust root. A copy re-signed with an
arbitrary P-256 key reports `key untrusted` (`issuer_signature.valid === false`),
including when `--jwks-file` points at the real JWKS.

```bash
# History is always on. A local snapshot:
npx xfuel-verify receipt.json --issuer-history issuer-history.json

# Recompute a published canonical preimage and check the kid window.
# curl -f stops on HTTP errors. Most receipts have no /preimage (a 404).
# A missing preimage is not a verification failure: omit --canonical-preimage.
curl -fsS "https://api.chit402.com/receipt/RECEIPT_ID?format=json" -o receipt.json
curl -fsS "https://api.chit402.com/.well-known/issuer-history.json?version=1" -o issuer-history.json
if curl -fsS "https://api.chit402.com/receipt/RECEIPT_ID/preimage" -o preimage.json; then
  npx xfuel-verify receipt.json --canonical-preimage preimage.json --issuer-history issuer-history.json
else
  npx xfuel-verify receipt.json --issuer-history issuer-history.json
fi

# Trust the published JWKS instead of (or in addition to) the pin
curl -o issuer-jwks.json https://api.chit402.com/.well-known/jwks.json
npx xfuel-verify receipt.json --jwks-file issuer-jwks.json --no-trusted-kid

# Fetch the issuer JWKS (https://api.chit402.com/.well-known/jwks.json)
npx xfuel-verify receipt.json --fetch-jwks
```

```typescript
import { verifyReceipt } from '@xfuel/verify';

const result = await verifyReceipt(receipt);
console.log(result.issuer_signature.valid);      // true only for a trusted key
console.log(result.issuer_signature.key_trusted);
console.log(result.amount_usdc);                 // from verified claims, not the outer copy
console.log(result.claim_mismatches);            // any signed path whose outer copy disagrees
console.log(result.unsigned_fields);             // outer paths the signature does not cover
console.log(result.verified_scope);              // 'signed_claims'
```

Amount, payer, payee, asset, and tx are read from the verified JWS claims.
Every signed path is compared with the outer receipt. A mismatch fails.
Paths the signature does not cover are `unsigned_fields` and are printed as
`UNVERIFIED`. Overall does not verify them. "Unsigned" here means "not inside
the receipt JWS", not "invalid". For example, an owner-view `payer_binding`
placed next to a receipt shows up as `payer_binding.*` in `unsigned_fields`:
that object carries its own EIP-712 signature (`ReceiptBinding`), which this
verifier does not check yet (the escrow contract and the gateway's
`verifyBinding` check it), and its presence does not change the verdict.
The outer document `schema` is
not a copy of the JWS `schema`. The CLI always checks the USDC `Transfer`
log for payer, payee, asset, and amount. `verifyReceipt(receipt, { checkPayer: true })`
is the same check. There is no CLI flag to skip it.

`xfuel-verify receipt.json inclusion.json head.json` also runs those receipt
checks. A matching inclusion proof does not make a tampered receipt VERIFIED.

A paid USDC receipt whose signed `binding.expected_commitment` is null is
reported as “No payment-binding commitment”, not as an unmetered or TFUEL receipt.

The CLI does **not** fetch JWKS unless `--fetch-jwks` or `--jwks-url` is set.
Exit code 1 is returned when the key is untrusted, the signature is invalid, or
a signed claim disagrees with the outer copy.

## Frozen Fields

These fields are immutable once set and verifiable by any third party:

- `task_id`: unique task identifier
- `route.provider`: compute hub (theta-edgecloud, akash-network)
- `route.model`: model that served the request
- `payment.gross_amount`: total charged in USDC atomic units
- `payment.ref`: settlement reference (network:txHash)
- `output.hash`: commitment to model output
- `proof.nullifier`: settlement proof add-on (coming soon, not active)

## Verification Algorithm

The binding commitment is computed as:

```solidity
// Payment-only binding
keccak256(abi.encodePacked(
  keccak256(payment_ref),
  keccak256(task_id),
  rail_discriminant,  // 1=usdc, 2=tfuel
  amount
))

// PBR (Payment-Bound Receipt): includes model + output
keccak256(abi.encodePacked(
  keccak256(payment_ref),
  keccak256(task_id),
  rail_discriminant,
  amount,
  model_commitment,
  output_hash
))
```

This matches `SP1ProofHooks.computePaymentCommitment` on-chain.

## Exit Codes (CLI)

| Code | Meaning |
|------|---------|
| 0 | `VERIFIED`. Every check passed, including the on-chain payer check |
| 0 | `VERIFIED_PUBLIC` (0.4.6). A public shell's attestation verified. Scope: settled amount, payee, tx, log position. The payer and fulfillment are not claimed |
| 1 | `INVALID`. Tamper, a bad signature, a revoked key, a payer mismatch, `NOT_IN_LOG` |
| 2 | `COULD_NOT_CHECK`. The log, the anchor, or the payer was not checked. An RPC timeout, a null or error result, a missing payer field, an unsigned public shell, or an unsupported rail is this code |

The command is `chit402-verify <id|url|file|-> [--issuer-history <file>] [--released <file>] [--served-response <file>] [--served-salt <hex>] [--request-file <file>] [--request-salt <hex>] [--response-file <file>] [--response-salt <hex>] [--json] [--offline]`. `-h`/`--help` and `-V`/`--version` exit 0. `--released` without a file is exit 2. `--offline` does not open a socket: a check that needs the network is not checked, and an http or https URL exits 2. A saved public receipt that already carries `inclusion.proof` and `inclusion.signed_head` is checked locally against that signed head. The on-chain transfer, the live log head, and the on-chain anchor are not checked offline, and that does not by itself change a passing embedded proof into exit 2. Exit 0 on that path is `VERIFIED_PUBLIC` with `payment_binding` `could_not_check`, and `--json` sets `offline` true. A missing proof or signed head stays exit 2. A signed head whose signature is null, empty, or stripped stays exit 2. A public shell without `public_attestation` stays exit 2 offline. A bad proof or signed head is exit 1. A signed epoch that is missing, or is not the receipt epoch, is exit 2 `log_epoch_mismatch`. An unsigned outer epoch that disagrees with the signed epoch is exit 1. A library call with `offline: true` is the same for that async context. A verifier call nested inside it, including one the caller starts from a fetch implementation or another callback, also runs offline. A timer or a detached task started inside the call stays offline afterward and fails closed. A concurrent call outside that context still checks the network. Any other flag, and any argument after `--`, exits 1. `unsupported_version` is exit 2 and is decided before any chain RPC. No flag turns it into a pass. A statement by itself does not ask an RPC. In pair mode, a transaction that every RPC reports as null is exit 1.

Already-served paid copies may carry a top-level possession `session` (64 lowercase hex) that was attached after signing, while the signed claim is `null`. `chit402-verify` 0.5.0 labels that one path `not covered by signature`. The exit code stays whatever the other checks give, and the label does not turn a failure into a pass. The session value is not printed. Public `verify_url` bodies never included that field, so their results are unchanged. Any other difference, including a `session` that is not that exact pair, is still `claim_mismatch`.

Duplicate-key detection needs `rawText`, the receipt bytes before `JSON.parse`. The CLI passes the file or stdin. A library object with no `rawText` cannot show an earlier duplicate, so the label is not applied and a differing `session` stays `claim_mismatch`. One leading U+FEFF is stripped before that scan. A scan that cannot finish withholds the label and leaves the other checks as they were.

Offline, with no RPC reachable, a signed receipt is exit 2. It is not exit 0. A fabricated `payment.ref` is also exit 2: the chain was not checked, so it is not a mismatch. Old receipts still verify when the signed transfer is on chain and the log check passes. Solana credits the signed payee in USDC; a missing payee is exit 2. The Base payer read waits 12 seconds. Each Base anchor call waits 8 seconds. The Solana payer read waits 30 seconds, and each Solana anchor call waits 30 seconds. The payer reads do not retry. Since 0.4.10 the anchor lookups do: each chain tries up to two attempts per endpoint (backoff 400 ms) over a public fallback list (Base: `mainnet.base.org`, `base-rpc.publicnode.com`, `1rpc.io/base`; Solana: `api.mainnet-beta.solana.com`, `solana-rpc.publicnode.com`), and starts no new attempt after 30 s on Base or 45 s on Solana. Setting `BASE_RPC_URL` or `SOLANA_RPC_URL` replaces that chain's list with your endpoint, still retried.

One confirmed anchor is enough (0.4.10). When the head claims both chains and one confirms the root while the other chain's RPC lookup only failed (error, timeout, or null), the anchor check passes. Human output adds a line such as `Solana not checked: its anchor RPC did not answer. The anchor was confirmed on Base only.`, and `--json` sets `log.partial: true`, `log.unchecked_anchors` (for example `["solana"]`) and `log.warnings` (for example `["solana:solana_rpc_error"]`). Only a transport failure counts: a network error, a timeout, or an HTTP error status. A JSON-RPC error object, a body that is not a JSON-RPC answer, a refused redirect, a bad RPC URL, or a malformed transaction is `*_rpc_rejected` (exit 2, not covered). An anchor reference in the signed head that is not a 64-byte base58 Solana signature or a `0x` + 64-hex Base hash is `anchor_ref_invalid` (exit 1), with no RPC call. A node that answers a well-formed reference with JSON-RPC -32602/-32600 (some public nodes do this for archive reads) is that endpoint rejecting the call: the next endpoint in the list is asked, and if none gives an answer the result is `*_rpc_rejected` (exit 2). Every check on a fetched transaction (calldata, sender, revert, memo, fee payer, slot) runs before the side reads (chain id, tip, genesis), so a failed side read cannot hide a mismatch. RPC calls do not follow redirects. Each call's deadline also covers reading the response body.

The payer check on a public shell reads the payment from Base. So when Base is unreachable the result is exit 2 `payer_unchecked` even if Solana confirms the anchor; in practice the one-chain rule helps when Solana is the chain that did not answer.

The verifier trusts the endpoint it reads, as in 0.4.9: a confirmation from the first endpoint that answers is not cross-checked against a second endpoint. An opt-in cross-check (ask two endpoints and require agreement) is planned for 0.4.11. A mismatch on either chain (memo, calldata, sender, fee payer, cluster, slot, reverted or failed tx) is still exit 1 and is never outvoted by the other chain. Any other unchecked state (not finalized, too shallow, not found) is not covered by the other chain. No chain confirmed is still exit 2. The epoch record is trusted only for a history key that was active at the verified head's `published_at` and was never revoked. The JSON verdict keys are unchanged. `payer_unchecked` is the reason when the payer check is the one that did not finish.

## Pending statement

A document whose top-level schema is `chit402.cs2.pending.v1`, or a JSON body that carries `chit402_pending` with that schema, is a signed promise that an anchor is still to come. It is not a receipt. Exit 0 is never printed for the statement alone. Pass the released v13 receipt with `--released <receipt.json>`. A missing or unreadable `--released` file is exit 2. The library takes the same file as `releasedText` or `releasedPath`, and takes `now` as unix seconds. The CLI uses the system clock. `--released` on an input that is not a pending statement is ignored, and the verdict keeps that input's own exit.

A v13 receipt that also carries `chit402_pending` stays a receipt. The extra key is labeled `not checked` and does not change the receipt's exit.

`verify_url` and other unsigned copies are shown with C0 and C1 controls, newlines, Unicode line separators, and bidi overrides and isolates removed, and each copy is capped at 200 characters. They are not fetched. Keys on the outer holder body are labeled not checked. A statement alone does not search the chain for an anchor. A bare compact JWS is exit 2: wrap it in the pending-statement envelope.

A statement may end with an optional `served` record and an optional `supersedes` hex. Without them, existing cases are byte-identical; new cases appended. `--served-response` is the saved response JSON and `--served-salt` is 64 hex characters. Both together rebuild the commitment. A match prints `served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)`. A mismatch prints `served: does not match what you supplied` and the receipt keeps its own exit. A missing record, salt, or response prints `served: not_checked` and does not change the exit. `received: not_signed` is printed with a record and is not a co-signature. A salt that is not 64 hex, or a response that is not a known form, is exit 2. When a released line is also supplied, `served.digest` must equal that line's content digest. A superseding chain shares the binding id, the served digest, and the served time, and each `supersedes` value is the sha256 of the previous statement. The binding id is the decimal chain id, a colon, and the tx hash as 64 lowercase hex with no `0x` prefix. A chain id is a non-negative safe integer, a bigint in that range, or a string of digits. The tx hash may carry a `0x` prefix or a colon-separated prefix, and mixed case is lowercased. The digest domain is `chit402-served/v1`. The log index is not part of the id. Each later `iat` is greater than or equal to the one before it. The copied fields are `schema`, `state`, `pending_id`, and the payment chain, tx hash, amount, and pay-to. A difference there is exit 1: `The superseding statements do not share the copied statement fields.` A chain or tx hash that differs is exit 1: `The superseding statements do not name the same payment transaction (chain and tx hash).` A rebook may change the log index, the leaf hash, the hour, the deadline, and finality. A superseding statement supplied without its predecessor keeps that statement's own exit. Without a salt and a response it prints `served: not_checked (salt_and_response_not_supplied)`. When both are supplied, the served check prints matched only if the rebuilt digest equals the record, and otherwise prints the mismatch line. Supply the full chain to compare a statement against a released line. A supplied predecessor with the wrong hash is exit 1. A statement array holds at most 32 statements. A longer array is exit 1. An exit 1 verdict prints `served: not_checked (verdict_invalid)` and does not print `served: matched`. Unsigned copies also drop U+200B through U+200F, U+061C, and U+FEFF. Publish chit402-verify 0.5.0 before either served flag is enabled on a gateway.

- `pending_anchor`: no anchor was given with the statement. Exit 2. The human line is PENDING.
- `anchor_overdue`: the signed deadline has passed and no anchor was given. Exit 2. The human line is PENDING. `--json` sets `deadline_passed` true. The clock does not make this exit 1.
- `leaf_mismatch`: the statement leaf hash is not the leaf hash of the released line. Exit 1. The leaf is SHA-256 of a `0x00` prefix plus the line bytes.
- `hour_start_mismatch`: `hour_start` is not the hour of the payment block (`floor(block time / 3600) * 3600`). Exit 1.
- `pending_statement_invalid`: the statement does not match the signed statement rules, or an envelope copy differs from the signed value. Exit 1.
- `unsupported_alg`: the signature algorithm is not ES256, so it was not checked. Exit 2.

A released receipt that verifies on its own is exit 0. If the anchor block time is after the signed deadline, the exit stays 0 and the pair adds `anchored_late`. An anchor time equal to the deadline is on time. The statement's signed chain, tx hash, local log index, amount, and payTo must equal the released line. A mismatch is exit 1. A released line that is not 2,048 lowercase hex characters is `bad_receipt`. `hour_start` must not be later than `iat`, and `anchor_deadline` must be at least 7200 seconds after `hour_start`. A receipt that exits 1 or 2 on its own keeps that exit. In pair mode, a payment transaction that every configured RPC reports as null is exit 1 `tx_not_found`. `reorged` is a transaction that was seen and then lost or moved. One RPC URL, or RPCs that do not agree on the fields the decision reads, is exit 2.

## Receipts issued before the public log (Oct 2, 2026)

The public receipt log began on Oct 2, 2026. Its first receipt leaf (epoch 1, leaf index 1, after the genesis leaf) is `xfuel-39af100b-23dd-4d86-a16b-4556ca6796af`, issued 2026-10-02 17:30 UTC. Receipts issued before that have no log leaf, and their public shell shows `inclusion.leaf_hash: null`. The gateway pins that start time as `PUBLIC_LOG_START` in `services/gateway/src/receipt-shell.js`, because the epoch records carry roots and sizes, not times.

For those receipts the verifier gives exit 1 `NOT_IN_LOG`, on Base and on Solana alike. That is the documented result for a receipt with no log leaf, and this release does not change it.

This applies only to receipt ids of the form `chit-<uuid>` or `xfuel-<uuid>`. For other pre-log rows, such as foreign ingest receipts (`foreign-x402-...`) and register receipts (`register-...`), the verifier stops earlier and gives exit 2 `signed_receipt_unavailable`, so the note below does not apply to them.

What it means: no public log entry covers the receipt, so the log cannot show that the issuer committed to it, and a third party cannot confirm it from the log.

What it does not mean: it is not evidence of tampering or a forged signature. A receipt that predates the log fails the log check whether it is genuine or not, so exit 1 here does not tell those apart.

What can still be checked:
- Anyone can read the payment tx on its chain (Base or Solana) and see whether a USDC transfer of the stated amount went to the stated payee.
- The owner can run `npx chit402-verify@latest` on their signed receipt. In `--json`, `checks.signature`, `checks.key_window` and `checks.payment_binding` still report pass or fail. The overall result stays exit 1, because `checks.log_inclusion` is `fail`.

A public shell alone (no signed receipt) cannot check the signature or the payer: those checks are `could_not_check`.

The public shell JSON for such a receipt carries a `log_note` with the same plain text the receipt page shows, worded for its chain. A receipt with a public attestation (signed, pending, or withheld because it no longer matches the shell) gets no `log_note`. The verifier ignores it, and the verdict is the same with or without it.

## Public receipt attestation (0.4.6)

A public shell may carry `public_attestation: { "jws": "..." }`, or `{ "status": "pending" }` while it is being signed. The JWS typ is `chit402-public-receipt+jwt`. Its payload is not JSON: it is the line `chit402.public_receipt.v1` and a newline, then the RFC 8785 canonical claims. The claims are exactly `task_id`, `iss`, `issued_at` (minute), `attested_at` (minute), `payment` {`rail`, `ref`, `asset`, `payee`, `gross_amount`, `settled_amount`}, and `log` {`epoch`, `leaf_index`, `leaf_hash`}. `payload_version` and `v` are not allowed. The full-receipt hash is not part of it.

`VERIFIED_PUBLIC` (exit 0) needs all of these:
- The JWS parses to that exact shape, with canonical claim bytes.
- The kid is a verified issuer-history key, its JWK thumbprint is the kid, the signature verifies, and the key is active and never revoked for the whole `attested_at` minute.
- The id you asked for, and every outer shell field, equals the signed value. A swapped id is exit 1 `claim_mismatch`.
- A fresh inclusion proof for the signed leaf hash at the signed index reaches a trusted, anchored head. A different leaf is exit 1 `leaf_not_bound`. A different index is exit 1. A different epoch, or (0.4.7) a log that serves no epoch, is exit 2.
- The Base receipt is on chain 8453, succeeded, is at least 12 blocks deep, and holds exactly one USDC Transfer to the signed payee for the signed `settled_amount`. Other Transfers in the same tx are ignored; zero or two to the payee is exit 1 `transfer_mismatch`. The reported sender is the token sender, not `tx.from`. An RPC that does not answer, fewer than 12 blocks, or (0.4.7) a log marked `removed` is exit 2. Only the settled amount is checked on chain.

A malformed or invalid attestation is exit 1. It never falls back to `signed_receipt_unavailable`. A pending one is exit 2. Base only; Solana is a later release. Every published verifier from 0.3.0 to 0.4.5 rejects the tagged payload. `verifyIssuerJws` refuses this typ, so the attestation cannot stand in for a receipt, tree head, epoch, refusal, or history signature.

## EIP-712 fixed heads and payer bindings

Both are off on the issuer until enabled. When one is present the verifier checks it; when it is absent, output is the same as before.

- **Fixed head.** A tree head may carry `fixed_head` (schema `chit402.tree_head_eip712.v1`): an EIP-712 `TreeHead(uint32 epoch,uint64 tree_size,bytes32 root,uint64 published_at,bytes32 kid)` signed with the head's P-256 key over `sha256(0x1901 || domainSeparator || structHash)`. The domain is `Chit402TreeHead`, version `1`, chainId 84532, and the receipt-log salt. Its message must equal the signed JWS head (epoch, tree_size, root, published_at in seconds, kid as bytes32). When the head verified and the fixed head matches, the JSON log block has `fixed_head: "verified"`. A mismatch is exit 1 `fixed_head_invalid`, on the full path and on the public-attestation path. A head with a mismatched fixed head is not used for `NOT_IN_LOG` either.
- **Payer binding.** The owner view may carry `payer_binding: { status: "signed", binding, payer_salt }` with `row_hash`. The binding (schema `chit402.receipt_binding_eip712.v1`) is `ReceiptBinding(bytes32 leaf_hash,bytes32 payer_commitment,uint64 amount_atomic,bytes32 asset_id,bytes32 kid)` in the `Chit402ReceiptBinding` domain (chainId 84532). It is checked under the key that verified the receipt, against the signed claims only: the signed `payment.ref` must be a string on Base mainnet (`base:` or `eip155:8453:`), the asset Base USDC, the amount the signed `gross_amount`, the leaf `sha256(0x00 || task_id|row_hash)`, and the commitment must open to the signed payer with `payer_salt`. A mismatch is exit 1 `payer_binding_invalid`. Without `row_hash` or `payer_salt` the binding is reported as not checked and the verdict does not change. A `payer_binding` with status `pending` or `missing` prints nothing; any other status (or a value that is not an object) is reported as `not checked (status_unknown)` and the verdict does not change.

**Checking a binding copied from the owner view.** The owner view returns `row_hash` at the top level of its body, beside `payer_binding`, not inside it. A receipt with only `payer_binding` pasted in is reported as `not checked (row_hash_missing)` and the verdict does not change. To have the binding checked, copy both onto the receipt:

```json
{ "...": "the receipt", "row_hash": "<owner view row_hash>", "payer_binding": "<owner view payer_binding>" }
```

`row_hash` is read the same way as for the log leaf: the top-level `row_hash` and `book_chain.row_hash` must agree when both are present. If they differ the binding fails with `row_hash_mismatch` (exit 1 `payer_binding_invalid`).

`verifyReceipt` reports `payer_binding: { checked, valid, reason? }` only when a signed binding is present. The checks are also exported (`verifyFixedHeadEip712`, `verifyReceiptBindingEip712`).

## Receipt versions

The signed JWS payload is the version. It is an exact JSON number. Strings, booleans, arrays, null, and non-integers are `unsupported_version`. `11.0` and `1.1e1` are the number 11.

| Signed field | Accepted |
|---|---|
| `v` | `11`, and the claims must not contain `payload_version` |
| `payload_version` | integers `1` through `10`, and `11` only when `issuer_root` is signed |
| refusal `payload_version` | integers `1`, `2`, `3` |
| neither field | outer version `4` or `5`, and no field introduced at v6 or later (`version_source: inferred`) |

An outer `v` or `issuer_signature.payload_version` that differs in value or type is `version_mismatch`. A `v` or `payload_version` in the JWS protected header is ignored.

Use `chit402-verify` 0.4.9 or later. Older versions may print VERIFIED for formats or documents they should refuse. `--help` and `--version` print this list.

A v13 body is read from a file, from stdin, or from a JSON string. A duplicate key at any depth in that text is `bad_receipt`. `JSON.parse` keeps the last value, so a library caller that passes an already-parsed object cannot be checked for duplicates.

## API Reference

### `verifyBinding(receipt)`

Verify payment binding locally. Returns:

```typescript
{
  verified: boolean;
  expected: string | null;
  recomputed: string | null;
  matches: boolean;
  covers: string[];
  reason?: string;
}
```

### `verifyNullifier(receipt, options?)`

Verify nullifier is anchored on-chain. Requires network access.

```typescript
{
  verified: boolean;
  nullifier: string | null;
  anchored: boolean | null;
  reason?: string;
}
```

### `verifyReceipt(receipt, options?)`

Full verification combining binding and optional nullifier check.

```typescript
{
  receipt_id: string;
  binding: BindingVerification;
  nullifier: NullifierVerification;
  output_hash: string | null;
  hub: string | null;
  model: string | null;
  amount_usdc: string | null;
  tx: string | null;
  overall: 'verified' | 'partial' | 'failed';
  verdict: { result: string; exit_code: 0 | 1 | 2; reason: string | null; checks: object };
  errors: string[];
}
```

## Build digest

`npm run digest` writes `BUILD_DIGEST.txt`. That file is the SHA-256 of the sorted `src/**/*.ts` listing, not a bit-reproducible `tsc` binary. The same sources produce the same digest. The receipt-tree genesis leaf copies this digest so a holder can see which verifier source the issuer vouches for. It does not prove the process that served the receipt ran that exact binary.

## License

Apache-2.0
