# Served record

A served record is Chit's commitment to the response body it assembled for a payment. Chit signs "I committed to a response with this digest at this time, for this payment." It is Chit's own act. It is not a buyer signature, and it is not a check that the buyer received the body.

The canonical form is `chit402-served-body-v1`. The body is RFC 8785 bytes of the profile, `model_served`, and the assembled choice (`content`, `tool_calls`, `finish_reason`). `model_served` equals the response body's `model` field. On a stream it equals the chunk `model`. A third party rebuilds the digest from what they received. It is not a provider-reported model. The HTTP envelope, the pending statement, and receipt fields are not part of that body.

The digest is SHA-256 over the domain `chit402-served/v1`, a separator, a fresh 32-byte salt, the binding id, and those canonical bytes. The salt is returned once, in the response header `X-Chit-Served-Salt`, and only when the signed statement or the signed output claim contains that digest. It is not stored. A later request answered from a stored copy has no salt.

The binding id for a house line is `chain:tx`. `chain` is a decimal integer with no prefix. `tx` is 64 lowercase hex characters and has no `0x` prefix. The domain prefix on the digest stays `chit402-served/v1`. This id is the payment's chain and transaction, the same pair a legacy receipt names with `payment.ref`. Amount and pay-to stay on the signed statement and are compared on their own. The Transfer's position in the receipt can move when that transfer is rebooked; the served digest stays the one committed at serve time. A verifier reads `payment.chain_id` and `payment.tx_hash` on the signed statement, and `chainId` and `txHash` on the line. A legacy receipt binds with `payment.ref`.

`served_at` is the issuer clock at serve time. It is not a dating proof.

The statement carries an optional trailing `served` object (`form`, `digest`, `served_at`, `route`) when a record was built and the pending-statement flag is on. The same digest is the line's `contentDigest` on a new block-ready booking. The flag stays off unless an operator turns it on. A legacy receipt carries the same object under the signed output claim only when `SERVED_LEGACY_ENABLED` is on. That flag is read once at boot. Unset is off. Exactly `true` is on. `false` refuses boot, and so does any other value. Roll back by unsetting `SERVED_LEGACY_ENABLED` and restarting. Do not set it to `false`. An issuer-root signature uses a payload that has no `served` object, and that response sends no salt.

Part B of this record, and a published chit402-verify 0.5.0 that reads it, have to land before either flag is turned on.

A stream whose result has `tool_calls` does not get a record: the stream body is empty content and finish `stop`, so a buyer cannot rebuild the committed choice. `/v1/responses` does not get a record yet: the record would commit to a chat-shaped body the buyer does not receive.

A 202 hold sends no salt. The booked line can already carry the digest when the HTTP response later falls back to that hold. That is a known gap: the line may commit to a body that hold did not send. A verifier that has the digest and no salt reads that as `not_checked`.

A rebook that already has a statement issues one superseding statement when the pending-statement flag is on. It keeps the same served block and the same `served_at`, and it sets `supersedes` to the SHA-256 of the previous statement. The previous statement stays in the row history. A rebook whose new block falls in a different hour is refused at statement signing. The line on the row is already the new line, and the stored statement still names the previous leaf. A failed or crashed superseding statement is tried again on a later scheduler tick, only for a `pending_anchor` row. The wait grows and stops growing at five minutes. It does not stop for good. A null return because the flag is off is not a failure and does not count. A flag-off tick clears a supersede wait only when one is set. It does not write when the row has no wait. Turning the flag back on can sign on the next tick. The flag off signs none.

A stream whose content is null and that has no tool calls commits to empty content, which is what the stream emits. When either served flag is on, leading whitespace stays on the first content delta, so the chunks rebuild the committed content. When both flags are off, that first delta matches main: the leading whitespace is not in the first piece. A throw after a house pending statement is signed, and before the salt header is set, replaces that signature with one that has no served object. A legacy receipt is not re-signed. `buildReceipt` reuses the stored JWS, so a throw after that signature can leave a signed served digest with no salt. A verifier reads that as `not_checked`, the same as the 202 hold.

Labels:

- `served: matched`: Chit committed to these bytes at serve time; not acknowledged by the buyer.
- `received`: reserved for an optional buyer co-sign. Nothing here produces that label.
- `not_checked`: an old receipt, a missing record, a missing salt, or an unknown form.

A missing record changes nothing. The response, the receipt, and the statement stay as they were.
