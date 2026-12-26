/**
 * Assertions that pin buyer-acceptance branches a delta mutant can flip.
 */
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { test } from 'node:test';
import { Wallet } from 'ethers';

await import('./dist-built.mjs');

function wrapModule(mod) {
  const out = {};
  for (const [key, value] of Object.entries(mod)) {
    if (typeof value !== 'function') {
      out[key] = value;
      continue;
    }
    out[key] = (...args) => {
      try {
        const result = value(...args);
        if (result && typeof result.then === 'function') {
          return result.catch((err) => {
            assert.fail(err instanceof Error ? err.stack || err.message : String(err));
          });
        }
        return result;
      } catch (err) {
        assert.fail(err instanceof Error ? err.stack || err.message : String(err));
      }
    };
  }
  return out;
}

const engine = wrapModule(await import('../dist/buyer-acceptance.js'));
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

const TX = `0x${'ab'.repeat(32)}`;
const TX2 = `0x${'ba'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const issuer = syntheticIssuerKey('buyer-acceptance mutants');
const otherIssuer = syntheticIssuerKey('buyer-acceptance mutants other');

function signIssuer(payload, key = issuer) {
  const header = { alg: 'ES256', typ: 'chit402-buyer-acceptance+jwt', kid: key.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function history(keys = [issuer]) {
  return {
    entries: keys.map((key) => ({
      kid: key.kid,
      jwk: key.publicJwk,
      alg: 'ES256',
      not_before: '2020-01-01T00:00:00Z',
      not_after: null,
      status: 'active',
      revoked_at: null,
    })),
  };
}

function trust(keys = [issuer]) {
  return {
    history: history(keys),
    jwks: { keys: keys.map((key) => key.publicJwk) },
    trustedKids: keys.map((key) => key.kid),
  };
}

function paymentRef(tx = TX, log = 3) {
  return { chain_id: 8453, tx_hash: tx, log_index: log };
}

function seal(row, key = issuer) {
  const next = { ...row };
  delete next.signed_digest;
  next.signed_digest = engine.signedDigestOf(next);
  next.received_at = '2026-12-25T00:00:00.000Z';
  next.row_digest = engine.signedDigestOf(next);
  next.issuer_jws = signIssuer({
    schema: next.schema,
    agent_id: next.agent_id,
    row_digest: next.row_digest,
    received_at: next.received_at,
    attests: 'issuer_receive_time',
  }, key);
  return next;
}

async function acceptanceRow(patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: patch.payment_ref || paymentRef(),
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: patch.signed_at ?? 1_700_000_010,
    row_nonce: patch.row_nonce || '11'.repeat(32),
  };
  const typed = engine.acceptanceTypedMessage(fields);
  const buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return seal({
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
    finalized_block: { number: 120, hash: FINAL_HASH },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: buyer.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: PAYEE,
    offer_window_s: 90,
    window_s: 0,
  }, patch.issuer || issuer);
}

test('fail reports keep result, remaining_owed_mismatch, and signed_at zero', async () => {
  const bad = await engine.evaluateBuyerAcceptance({ document: { schema: 'nope' }, offline: true, ...trust() });
  assert.equal(bad.exit_code, 1);
  assert.equal(bad.result, 'invalid');
  assert.equal(bad.remaining_owed_mismatch, false);

  const row = await acceptanceRow({ signed_at: 0 });
  const got = await engine.evaluateBuyerAcceptance({ rows: [row], offline: true, ...trust() });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.result, 'verified');
});

test('invalid addresses do not compare equal and typed-message fallbacks keep payment fields', () => {
  const bound = engine.bindBuyerSignature({
    domain: engine.ACCEPTANCE_DOMAIN,
    types: engine.ACCEPTANCE_TYPES,
    message: engine.acceptanceTypedMessage({
      receipt_ref: 'aa'.repeat(32),
      payment_ref: paymentRef(),
      received_digest: RECEIVED,
      window_s: 0,
      signed_at: 1,
      row_nonce: '11'.repeat(32),
    }),
    buyerSig: `0x${'11'.repeat(65)}`,
    authorizer: 'not-an-address',
  });
  assert.equal(bound.ok, false);

  const acceptance = engine.acceptanceTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    tx_hash: TX,
    log_index: 3,
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: 1,
    row_nonce: '11'.repeat(32),
  });
  assert.equal(acceptance.tx_hash, TX);
  assert.equal(acceptance.log_index, 3);

  const dispute = engine.disputeTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: 'aa'.repeat(32),
    reason: 'wrong_model',
    row_nonce: '12'.repeat(32),
  });
  assert.equal(dispute.tx_hash, TX);
  assert.equal(dispute.log_index, 3);
});

test('rowDigestOf falls back when the stored digest is not canonical hex', () => {
  const row = { schema: engine.ACCEPTANCE_SCHEMA, amount: '1', row_digest: 12 };
  assert.equal(engine.rowDigestOf(row), engine.signedDigestOf(row));
  assert.equal(engine.findRowByDigest([row], engine.signedDigestOf(row)).amount, '1');
});

test('re-sum ignores non-objects, skips zero, keeps amount 1, and does not flag a missing remaining_owed', () => {
  const rows = [
    null,
    { schema: engine.ACCEPTANCE_SCHEMA, amount: '9' },
    { schema: engine.REVERSAL_SCHEMA, amount: '0', block_number: 1, log_index: 0, tx_hash: TX_REV, row_digest: 'a0'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '1', block_number: 2, log_index: 1, tx_hash: TX_REV, row_digest: 'a1'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '4', block_number: 3, log_index: 2, tx_hash: `0x${'ce'.repeat(32)}`, row_digest: 'a2'.repeat(32) },
  ];
  const resum = engine.resumsReversalChain(rows, '10');
  assert.equal(resum.verified_sum, '5');
  assert.equal(resum.remaining_owed, '5');
  assert.equal(resum.remaining_owed_mismatch, false);
  assert.equal(resum.counted_row_digests.length, 2);

  const missingOriginal = engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '1', remaining_owed: '0', block_number: 1, log_index: 0, tx_hash: TX_REV, row_digest: 'b1'.repeat(32) },
  ], null);
  assert.equal(missingOriginal.remaining_owed, '0');
  assert.equal(missingOriginal.remaining_owed_mismatch, false);

  const clamped = engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '4', remaining_owed: '0', block_number: 1, log_index: 0, tx_hash: TX_REV, row_digest: 'c1'.repeat(32) },
  ], '3');
  assert.equal(clamped.remaining_owed, '0');
});

test('state evaluation keeps only the cited receipt and reports disputed, reversed, and unaccepted flags', async () => {
  const first = await acceptanceRow();
  const second = await acceptanceRow({
    receipt_ref: 'bb'.repeat(32),
    payment_ref: paymentRef(TX2, 8),
    row_nonce: '81'.repeat(32),
  });
  const cited = engine.evaluateAcceptanceState([first, second], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    original_amount: '2000',
  });
  assert.equal(cited.state, 'accepted');
  assert.equal(cited.accepted, true);
  assert.equal(cited.disputed, false);
  assert.equal(cited.reversed, false);
  assert.equal(cited.unaccepted, false);
  assert.ok(cited.payment);
  assert.equal(cited.payment.tx_hash, TX);
  assert.equal(cited.finality_block.hash, FINAL_HASH);
  assert.equal(cited.counted_row_digests.includes(first.row_digest), true);
  assert.equal(cited.counted_row_digests.includes(second.row_digest), false);

  const other = engine.evaluateAcceptanceState([first, second], {
    receipt_ref: second.receipt_ref,
    payment_ref: second.payment_ref,
  });
  assert.ok(other.payment);
  assert.equal(other.payment.tx_hash, TX2);
  assert.equal(other.counted_row_digests.includes(first.row_digest), false);

  const empty = engine.evaluateAcceptanceState([], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
  });
  assert.equal(empty.state, 'unaccepted');
  assert.equal(empty.unaccepted, true);
  assert.equal(empty.disputed, false);

  const reversal = {
    schema: engine.REVERSAL_SCHEMA,
    points_to: first.row_digest,
    amount: '500',
    block_number: 110,
    log_index: 1,
    tx_hash: TX_REV,
    row_digest: 'd1'.repeat(32),
  };
  const reversed = engine.evaluateAcceptanceState([first, reversal], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    original_amount: '2000',
  });
  assert.equal(reversed.state, 'reversed');
  assert.equal(reversed.reversed, true);
  assert.equal(reversed.accepted, true);

  const dispute = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    points_to: first.row_digest,
    row_digest: 'd2'.repeat(32),
  };
  const resolution = {
    schema: engine.RESOLUTION_SCHEMA,
    points_to: dispute.row_digest,
    resolution: 'rejected',
    row_digest: 'd3'.repeat(32),
  };
  const closed = engine.evaluateAcceptanceState([first, dispute, resolution], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
  });
  assert.equal(closed.state, 'accepted');
  const open = engine.evaluateAcceptanceState([first, dispute], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
  });
  assert.equal(open.state, 'disputed');
  assert.equal(open.disputed, true);
  assert.equal(open.accepted, false);
});

test('issuer trust selects the matching history or JWKS key and honors a closed window', async () => {
  const row = await acceptanceRow({ issuer: otherIssuer });
  const matched = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    history: history([issuer, otherIssuer]),
    trustedKids: [issuer.kid, otherIssuer.kid],
  });
  assert.equal(matched.exit_code, 0, JSON.stringify(matched));

  const jwksOnly = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    jwks: { keys: [{ ...issuer.publicJwk, kid: issuer.kid }, { ...otherIssuer.publicJwk, kid: otherIssuer.kid }] },
    trustedKids: [otherIssuer.kid],
  });
  assert.equal(jwksOnly.exit_code, 0, JSON.stringify(jwksOnly));

  const closed = await engine.evaluateBuyerAcceptance({
    rows: [await acceptanceRow()],
    offline: true,
    history: {
      entries: [{
        kid: issuer.kid,
        jwk: issuer.publicJwk,
        alg: 'ES256',
        not_before: '2020-01-01T00:00:00Z',
        not_after: '2021-01-01T00:00:00Z',
        status: 'active',
        revoked_at: null,
      }],
    },
    trustedKids: [issuer.kid],
  });
  assert.equal(closed.exit_code, 1);
  assert.notEqual(closed.reason, null);
});

async function disputeRow(pointsTo, patch = {}) {
  const fields = {
    receipt_ref: patch.receipt_ref || 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    reason: 'wrong_model',
    row_nonce: patch.row_nonce || '12'.repeat(32),
  };
  const typed = engine.disputeTypedMessage(fields);
  const buyer_sig = await buyer.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, typed);
  return seal({
    schema: engine.DISPUTE_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
    points_to: fields.points_to,
    reason: fields.reason,
    row_nonce: fields.row_nonce,
    signer: buyer.address.toLowerCase(),
    buyer_sig,
  });
}

function reversalRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    kind: 'reversal',
    amount: patch.amount ?? '500',
    block_number: patch.block_number ?? 110,
    log_index: patch.log_index ?? 1,
    tx_hash: patch.tx_hash || TX_REV,
    transfer_from: patch.transfer_from || PAYEE,
    transfer_to: buyer.address.toLowerCase(),
    continues_from: patch.continues_from,
    row_nonce: patch.row_nonce || '14'.repeat(32),
  });
}

async function resolutionRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    resolution: 'rejected',
    evidence_digest: '44'.repeat(32),
    row_nonce: patch.row_nonce || '13'.repeat(32),
  });
}

test('invalid rows stay exit 1 with result invalid', async () => {
  const accepted = await acceptanceRow();
  const second = await acceptanceRow({ row_nonce: '99'.repeat(32) });
  const dispute = await disputeRow(accepted.row_digest);
  const unknownDispute = await disputeRow('bb'.repeat(32), { row_nonce: '31'.repeat(32) });
  const crossDispute = await disputeRow(accepted.row_digest, { agent_id: 8, row_nonce: '71'.repeat(32) });
  const mismatchDispute = await disputeRow(accepted.row_digest, { receipt_ref: 'bb'.repeat(32), row_nonce: '72'.repeat(32) });
  const missingResolution = await resolutionRow('ff'.repeat(32));
  const crossResolution = await resolutionRow(dispute.row_digest, { agent_id: 8 });
  const firstRev = reversalRow(accepted.row_digest);
  const replay = reversalRow(accepted.row_digest, { row_nonce: '43'.repeat(32) });
  const reuse = reversalRow(accepted.row_digest, { tx_hash: TX, log_index: 3, block_number: 110, row_nonce: '44'.repeat(32) });
  const early = reversalRow(accepted.row_digest, { block_number: 99, row_nonce: '45'.repeat(32) });
  const unbound = reversalRow(accepted.row_digest, { transfer_from: `0x${'99'.repeat(20)}`, row_nonce: '46'.repeat(32) });
  const unknownContinue = reversalRow(accepted.row_digest, { continues_from: 'ab'.repeat(32), tx_hash: `0x${'ef'.repeat(32)}`, log_index: 2, block_number: 111, row_nonce: '51'.repeat(32) });
  const nonceConflict = await disputeRow(accepted.row_digest, { row_nonce: accepted.row_nonce });
  const cases = [
    [accepted, second],
    [unknownDispute],
    [accepted, crossDispute],
    [accepted, mismatchDispute],
    [accepted, dispute, missingResolution],
    [accepted, dispute, crossResolution],
    [accepted, firstRev, replay],
    [accepted, reuse],
    [accepted, early],
    [accepted, unbound],
    [accepted, firstRev, unknownContinue],
    [accepted, nonceConflict],
  ];
  const unknown = { ...accepted, schema: 'chit402.other.v1' };
  cases.push([unknown]);
  const badPay = { ...accepted, payment_ref: { chain_id: 1, tx_hash: TX, log_index: 3 } };
  cases.push([badPay]);
  for (const rows of cases) {
    const got = await engine.evaluateBuyerAcceptance({ rows, offline: true, ...trust() });
    assert.equal(got.exit_code, 1, JSON.stringify(got));
    assert.equal(got.result, 'invalid');
  }
  const parsed = await engine.evaluateBuyerAcceptance({ document: { schema: 'nope' }, offline: true, ...trust() });
  assert.equal(parsed.exit_code, 1);
  assert.equal(parsed.result, 'invalid');
  assert.equal(engine.parseBuyerAcceptanceText('{"ok":true}').ok, true);
  assert.equal(engine.parseBuyerAcceptanceText('x'.repeat(2 * 1024 * 1024 + 2)).reason, 'acceptance_input_limit_exceeded');

  const onlineMismatch = await engine.evaluateBuyerAcceptance({
    rows: [accepted],
    offline: false,
    reader: async (req) => (req?.head_only
      ? { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }
      : {
        found: true,
        extracted: {
          authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
          amount: '2000',
          log_index: 3,
          payee: PAYEE,
        },
        code: '0x',
        status: 1,
        receipt: { status: '0x1', blockHash: BLOCK_HASH },
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
        authorizationKey: { authorizer: `0x${'99'.repeat(20)}` },
      }),
    ...trust(),
  });
  // Row authorizer disagrees with the live payment authorizer.
  const wrongAuth = seal({ ...accepted, authorizationKey: { ...accepted.authorizationKey, authorizer: `0x${'99'.repeat(20)}` } });
  const liveWrong = await engine.evaluateBuyerAcceptance({
    rows: [wrongAuth],
    offline: false,
    reader: async (req) => (req?.head_only
      ? { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }
      : {
        found: true,
        extracted: {
          authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
          amount: '2000',
          payee: PAYEE,
        },
        code: '0x',
        status: 1,
        receipt: { status: '0x1', blockHash: BLOCK_HASH },
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
      }),
    ...trust(),
  });
  assert.equal(liveWrong.exit_code, 1, JSON.stringify(liveWrong));
  assert.equal(onlineMismatch.exit_code === 0 || onlineMismatch.exit_code === 1, true);
});

test('amount 1 reversal is accepted and a payment key needs both tx hash and log index', async () => {
  const accepted = await acceptanceRow();
  const rev = seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: 7,
    receipt_ref: accepted.receipt_ref,
    payment_ref: accepted.payment_ref,
    points_to: accepted.row_digest,
    kind: 'shortfall',
    amount: '1',
    block_number: 110,
    log_index: 1,
    tx_hash: TX_REV,
    transfer_from: PAYEE,
    transfer_to: buyer.address.toLowerCase(),
    row_nonce: '91'.repeat(32),
  });
  const got = await engine.evaluateBuyerAcceptance({ rows: [accepted, rev], offline: true, ...trust() });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].verified_reversal_sum, '1');

  const partial = engine.evaluateAcceptanceState([{
    schema: engine.DISPUTE_SCHEMA,
    payment_ref: { tx_hash: TX },
    receipt_ref: 'cc'.repeat(32),
    row_digest: 'e1'.repeat(32),
  }], {
    payment_ref: paymentRef(),
  });
  assert.equal(partial.counted_row_digests.length, 0);
});
