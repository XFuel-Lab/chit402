# Pending finality

A Chit402 Base payment is booked when the transfer receipt is status 1 and the block number, hash, and timestamp have been read. The intake row is `pending_anchor` with `finality: pending`. The HTTP response is **202**, `Retry-After: 30`, and `pending_anchor`. `error.type` is `pending_anchor`, `retryable` is false, and the message is `Payment accepted. Receipt pending anchor. Do not pay again.` `pending_id` and `verify_url` stay on the body. It is not a 503 and it is not a 402 after the transfer has been seen. Resending the same payment header is free and does not settle again. A new authorization with the same `Idempotency-Key` and the same body receives that same 202, including the same `pending_id`, for 24 hours and does not settle again.

The leaf is sealed only after the sealer RPCs that answer agree a finalized block `F` and the leaf's own block hash. An error or a disagreement seals nothing. That check runs at close, once per close. A committed set is not filtered again on recovery.

A Solana payment, while v13 issuance is on, keeps the legacy receipt. The response header is `x-chit402-receipt-track: legacy-solana`. The same payment can be resent, and that retry reads finalized again. `GET /receipt/{pending_id}` returns the state to anyone and the receipt body only to the original payment header.

Code: `services/gateway/src/v13-issue.js` (book at status 1), `services/gateway/src/openai-gateway.js` (`v13PaidHookFailure`, `isBaseHousePayment`), `services/chit-sealer/close.js` (`sealCandidates`), `services/chit-sealer/rpc-base.js` (`agreeCloseFinality`).

Finality on a public body is the finality of the payment block. A sealed row is final by construction, because a leaf is sealed only after the sealer RPCs agree a finalized block. `state` carries the anchor (`pending_anchor` until the epoch is released); `finality` carries the payment block.

## What `hourStart` means

`hourStart` is the epoch's slot: a finished hour, a multiple of 3600, strictly increasing, with `hourStart + 3600 <= block.timestamp` at anchor time (`contracts/chit-simple/ABI.md` rules 5 to 7). The epoch commits the whole log up to `size`, so it can include payments made after `hourStart + 3600` that were sealed before the anchor, most visibly on the first close after an idle period. A payment's own time is `blockTime` inside its signed line, not `hourStart`. `hourStart` is a lower bound on when the anchor was made, not an upper bound on when a covered payment happened. A reader must not treat `hourStart` as the time of any payment in the epoch.

## `/health`

`last_anchored_tx`, `last_anchored_root`, `unanchored_leaves`, and `anchor_lag_s` describe the legacy receipt log only. `v13_anchor` describes the v13 sealer. One paid v13 request also appends one legacy log leaf, so `unanchored_leaves` can read 1 after a v13 payment until the legacy tail anchors (default tail max age 3600 s).
