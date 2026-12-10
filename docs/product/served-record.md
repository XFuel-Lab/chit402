# Served record

A served record is Chit's commitment to the response body it assembled for a payment. Chit signs "I committed to a response with this digest at this time, for this payment." It is Chit's own act. It is not a buyer signature, and it is not a check that the buyer received the body.

The canonical form is `chit402-served-body-v1`. The body is RFC 8785 bytes of the profile, the model that was served, and the assembled choice (`content`, `tool_calls`, `finish_reason`). The HTTP envelope, the pending statement, and receipt fields are not part of that body.

The digest is SHA-256 over the domain `chit402-served/v1`, a separator, a fresh 32-byte salt, the binding id, and those canonical bytes. The salt is returned once, in the response header `X-Chit-Served-Salt`. It is not stored. A later request answered from a stored copy has no salt, and verification of that copy is not checked.

The binding id for a house line is the decimal chain id, a colon, and the 64-hex transaction hash. A verifier reads `payment.chain_id` and `payment.tx_hash` on the signed statement, and `chainId` and `txHash` on the line. A legacy receipt uses `payment.ref`.

`served_at` is the issuer clock at serve time. It is not a dating proof.

The statement carries an optional trailing `served` object (`form`, `digest`, `served_at`, `route`) when a record was built. The same digest is the line's `contentDigest` on the block-ready completion path when the pending-statement flag is on. The flag stays off unless an operator turns it on. A legacy receipt carries the same object under the signed output claim.

A rebook that already has a statement issues one superseding statement. It keeps the same served block and the same `served_at`, and it sets `supersedes` to the SHA-256 of the previous statement. The previous statement stays in the row history.

Labels:

- `served: matched` — Chit committed to these bytes at serve time; not acknowledged by the buyer.
- `received` — reserved for an optional buyer co-sign. Nothing here produces that label.
- `not_checked` — an old receipt, a missing record, a missing salt, or an unknown form.

A missing record changes nothing. The response, the receipt, and the statement stay as they were.
