# Pending finality

A Chit402 Base payment is booked when the transfer receipt is status 1 and the block number, hash, and timestamp have been read. The intake row is `pending_anchor` with `finality: pending`. While `PENDING_STATEMENT_ENABLED` is off, the HTTP response is **202**, `Retry-After: 30`, and `pending_anchor`. `error.type` is `pending_anchor`, `retryable` is false, and the message is `Payment accepted. Receipt pending anchor. Do not pay again.` `pending_id` and `verify_url` stay on the body. It is not a 503 and it is not a 402 after the transfer has been seen. Resending the same payment header is free and does not settle again. A new authorization with the same `Idempotency-Key` and the same body receives that same 202, including the same `pending_id`, for 24 hours and does not settle again.

The 202 contract stays for a row that is still awaiting a block, for `stream: true`, when signing or storing a pending statement fails, and while the flag is off.

## Pending statement

`PENDING_STATEMENT_ENABLED` is read once, by `loadPendingStatementFlag`, the first time a route table is registered. Unset, empty, and `false` are off. `true` is on. Any other value refuses that load and the error names the flag, not the value. Later loads return the captured value and do not read the environment again. `pendingStatementEnabled()` does not load the flag and does not read the environment. Before the load it is off. A paid request uses the captured value and does not throw if the environment changes later. The flag ships off. With it off, a paid house call stays the 202 above.

With it on, a house call whose payment is in a block and whose line is booked returns **200**. The 200 goes out only once both the statement and the handle are persisted; otherwise the 202 hold. The body is the completion plus one key, `chit402_pending`. That value is a signed statement (`chit402.cs2.pending.v1`), not a receipt. The released v13 receipt is unchanged and is still issued only when the anchor lands. `POST /v1/responses` uses the same 200. `POST /a2a-message` uses the same chat-completion body, so it carries `chit402_pending` too. A stream stays on the 202.

The statement is signed once per payment. Replays, the holder `GET` of `verify_url`, and a restart return the stored bytes. A `GET` without the payment header is 202 `{state: "pending_anchor", finality: "pending", pending_id}` while the payment is not anchored yet. That body has no `stage`. `finality` is pending on every non-released row. Once the receipt is released, the same GET is 200 `{state: "released", finality, pending_id}`. The page says anchored or not anchored yet. The statement is not on that public body. A different payment header does not receive it.

After that 200, the same Idempotency-Key with a new authorization is `409 payment_outcome_held` for 24 hours. The body is the handle (`pending_id`, `verify_url`, `payment_ref`) and a live state word. The message says the payment was already received for this key, not to pay again, and that this response is not the completion. It then says: `Fetch the statement from verify_url with the original payment header.` A new authorization cannot read the statement. The same payment header within 120 seconds still returns the original bytes. The 409 does not contain the completion or a payer address. A stored `reorged` word stays `reorged`. Each wallet holds 16 keyed slots. The list holds 256. The next keyed call is `503 idempotency_unavailable` before any charge. While the flag is on, that message names the limit and says a slot frees 24 hours after the oldest one started. While the flag is off, a full list keeps the existing sentence `Idempotency store is full. Do not pay again for a key that already settled.`

The anchor deadline on a new statement is the payment hour plus 10800 seconds. Issued statements keep the deadline they were signed with. The watcher flags a row past that stored deadline as `anchor_overdue` on the row. While the flag is on, `/health` `v13_anchor` includes an `anchor_overdue` count. While the flag is off, that object keeps its five fields. The watcher does not move the row to `refund_owed`. Turning the flag off does not stop the row flag, and it does not let retire turn a row that has a statement into a legacy receipt. A statement row can be marked `refund_owed` only after its signed deadline, or once it is already flagged overdue, and only when no committed receipt exists for its line.

## Flag gate

The flag stays off until all seven of these are true. This gateway does not check them. They are the owner's gate:

1. The closed flag is read once at boot.
2. A verifier release is on npm, identified by its tarball hash, the publish gate has passed, and the owner has said yes.
3. The issuer-history ceremony is done.
4. The old-verifier matrix never exits 0 on a real statement.
5. Flag-off bytes match this tree, and the deploy postcheck asserts `PENDING_STATEMENT_ENABLED` is off by name. The check must not print the value.
6. The owner turns the flag on, then one house smoke and an offline verify.
7. Rollback is the flag off. Statements already issued stay honored.

Flag on without a published verifier is not a supported state. Order: publish the verifier, merge and deploy this gateway dark, run the ceremony, then the owner turns the flag on.

## Anchor time and refunds

On time means the anchor transaction's finalized block time is less than or equal to the signed `anchor_deadline`. A passed deadline is exit 2 `anchor_overdue` from the verifier, never exit 1 from the clock. The verifier package reads the pending statement and keeps it PENDING until a released receipt is presented with it. Until that release, a pending statement does not verify as a receipt.

`refund_owed` is operator-only and one way. Nothing here moves a row on a timer. The move takes the payment lock, and the intake file lock re-checks the row: a committed receipt for the line refuses the refund, and a statement row is refused until its signed deadline has passed or the row is already flagged overdue. A `reorged` row can be marked `refund_owed` only after the transfer is seen again on chain and that confirmation is stored on the row. Until then the row stays `reorged` and the refund is refused with `reorg_unconfirmed`. The close holds the intake lock and reads the rows again immediately before it commits the epoch. An epoch that includes a `refund_owed` line is not committed, and recover refuses to broadcast it. Do not mark `refund_owed` on a row in a journaled epoch that isn't committed to the store until `recover()` has run; for store-committed epochs the refund is already refused. A code alert can come later. A seal asked to stamp a `refund_owed` row fails closed and stamps nothing for that call. A crash after the epoch commit and before the seal leaves the committed receipt in the store; the refund is refused and the seal can still win. A lost completion is not replayed. A later holder refund, if one is built, would require the payment header and would write `refund_owed` under that same lock. It is not built here.

The leaf is sealed only after the sealer RPCs that answer agree a finalized block `F` and the leaf's own block hash. An error or a disagreement seals nothing. That check runs at close, once per close. A committed set is not filtered again on recovery.

A Solana payment, while v13 issuance is on, keeps the legacy receipt. The response header is `x-chit402-receipt-track: legacy-solana`. The same payment can be resent, and that retry reads finalized again. `GET /receipt/{pending_id}` is 202 and says not anchored yet for anyone while the receipt is not released. That public body is `{state: "pending_anchor", finality: "pending", pending_id}` and has no `stage`. It says anchored once the receipt is released. The receipt body is returned only with the original payment header.

Code: `services/gateway/src/v13-issue.js` (book at status 1), `services/gateway/src/openai-gateway.js` (`v13PaidHookFailure`, `isBaseHousePayment`), `services/chit-sealer/close.js` (`sealCandidates`), `services/chit-sealer/rpc-base.js` (`agreeCloseFinality`).

While the receipt is not released, a public GET is 202 and says not anchored yet. The body is `{state: "pending_anchor", finality: "pending", pending_id}`: no `stage`. Once it is anchored, the public GET is 200 and says anchored, and the body includes `finality`.

## What `hourStart` means

`hourStart` is the epoch's slot: a finished hour, a multiple of 3600, strictly increasing, with `hourStart + 3600 <= block.timestamp` at anchor time (`contracts/chit-simple/ABI.md` rules 5 to 7). The epoch commits the whole log up to `size`, so it can include payments made after `hourStart + 3600` that were sealed before the anchor, most visibly on the first close after an idle period. A payment's own time is `blockTime` inside its signed line, not `hourStart`. `hourStart` is a lower bound on when the anchor was made, not an upper bound on when a covered payment happened. A reader must not treat `hourStart` as the time of any payment in the epoch.

## `/health`

`last_anchored_tx`, `last_anchored_root`, `unanchored_leaves`, and `anchor_lag_s` describe the legacy receipt log only. `v13_anchor` describes the v13 sealer. One paid v13 request also appends one legacy log leaf, so `unanchored_leaves` can read 1 after a v13 payment until the legacy tail anchors (default tail max age 3600 s).
