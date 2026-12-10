# Served record

A served record is Chit's commitment to the response body it assembled for a payment. Chit signs "I committed to a response with this digest at this time, for this payment." It is Chit's own act. It is not a buyer signature, and it is not a check that the buyer received the body.

The canonical form is `chit402-served-body-v1`. The body is RFC 8785 bytes of the profile, the model that was served, and the assembled choice (`content`, `tool_calls`, `finish_reason`). The HTTP envelope, the pending statement, and receipt fields are not part of that body.

The digest is SHA-256 over the domain `chit402-served/v1`, a separator, a fresh 32-byte salt, the binding id, and those canonical bytes. The salt is returned once, in the response header `X-Chit-Served-Salt`, and only when the signed statement or the signed output claim contains that digest. It is not stored. A later request answered from a stored copy has no salt.

The binding id for a house line is the decimal chain id, a colon, the 64-hex transaction hash, a colon, and the local log index: `chain:tx:local_log_index`. That index is the Transfer's index in the receipt, on the line that was booked. A rebook of the same transfer keeps this id. A verifier reads `payment.chain_id`, `payment.tx_hash`, and `payment.local_log_index` on the signed statement, and `chainId`, `txHash`, and `localLogIndex` on the line. A legacy receipt has no local log index, so its binding id stays `payment.ref`.

`served_at` is the issuer clock at serve time. It is not a dating proof.

The statement carries an optional trailing `served` object (`form`, `digest`, `served_at`, `route`) when a record was built and the pending-statement flag is on. The same digest is the line's `contentDigest` on a new block-ready booking. The flag stays off unless an operator turns it on. A legacy receipt carries the same object under the signed output claim only when `SERVED_LEGACY_ENABLED` is on. That flag defaults off. An issuer-root signature uses a payload that has no `served` object, and that response sends no salt.

A stream whose result has `tool_calls` does not get a record: the stream body is empty content and finish `stop`, so a buyer cannot rebuild the committed choice. `/v1/responses` does not get a record yet: the record would commit to a chat-shaped body the buyer does not receive.

A 202 hold sends no salt. The booked line can already carry the digest when the HTTP response later falls back to that hold. That is a known gap: the line may commit to a body that hold did not send.

A rebook that already has a statement issues one superseding statement when the pending-statement flag is on. It keeps the same served block and the same `served_at`, and it sets `supersedes` to the SHA-256 of the previous statement. The previous statement stays in the row history. A failed or crashed superseding statement is tried again on a later scheduler tick. The flag off signs none.

Labels:

- `served: matched` — Chit committed to these bytes at serve time; not acknowledged by the buyer.
- `received` — reserved for an optional buyer co-sign. Nothing here produces that label.
- `not_checked` — an old receipt, a missing record, a missing salt, or an unknown form.

A missing record changes nothing. The response, the receipt, and the statement stay as they were.
