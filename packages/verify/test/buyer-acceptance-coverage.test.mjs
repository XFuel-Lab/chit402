/**
 * Extra buyer-acceptance invariants. Throws are converted to assertions so
 * a mutant that crashes is not counted as a silent pass.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
const chain = wrapModule(await import('../dist/buyer-acceptance-chain.js'));
const api = wrapModule(await import('../dist/index.js'));
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const other = new Wallet(`0x${'88'.repeat(32)}`);
const issuer = syntheticIssuerKey('buyer-acceptance coverage');

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function signIssuer(payload, typ = 'chit402-buyer-acceptance+jwt') {
  const header = { alg: 'ES256', typ, kid: issuer.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function trust() {
  return {
    history: {
      entries: [{
        kid: issuer.kid,
        jwk: issuer.publicJwk,
        alg: 'ES256',
        not_before: '2020-01-01T00:00:00Z',
        not_after: null,
        status: 'active',
        revoked_at: null,
      }],
    },
    jwks: { keys: [issuer.publicJwk] },
    trustedKids: [issuer.kid],
  };
}

function paymentRef() {
  return { chain_id: 8453, tx_hash: TX, log_index: 3 };
}

function paymentBlock() {
  return { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 };
}

function seal(row) {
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
  });
  return next;
}

async function acceptanceRow(patch = {}) {
  const fields = {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: 1_700_000_010,
    row_nonce: patch.row_nonce || '11'.repeat(32),
    ...patch.fields,
  };
  const typed = engine.acceptanceTypedMessage(fields);
  const wallet = patch.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return seal({
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
    finalized_block: { number: 120, hash: FINAL_HASH },
    payment_block: paymentBlock(),
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: wallet.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: PAYEE,
    offer_window_s: 90,
    window_s: 0,
    ...(patch.row || {}),
  });
}

async function disputeRow(pointsTo, patch = {}) {
  const fields = {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    reason: patch.reason || 'wrong_model',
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

async function resolutionRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    resolution: patch.resolution || 'rejected',
    evidence_digest: '44'.repeat(32),
    row_nonce: patch.row_nonce || '13'.repeat(32),
  });
}

function reversalRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.REVERSAL_SCHEMA,
    agent_id: patch.agent_id ?? 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    kind: patch.kind || 'reversal',
    amount: patch.amount ?? '500',
    remaining_owed: patch.remaining_owed,
    block_number: patch.block_number ?? 110,
    log_index: patch.log_index ?? 1,
    block_hash: REV_HASH,
    tx_hash: patch.tx_hash || TX_REV,
    transfer_from: PAYEE,
    transfer_to: buyer.address.toLowerCase(),
    continues_from: patch.continues_from,
    row_nonce: patch.row_nonce || '14'.repeat(32),
  });
}

async function verify(rows, extra = {}) {
  return engine.evaluateBuyerAcceptance({ rows, offline: extra.offline !== false, ...trust(), ...extra });
}

function livePayment(overrides = {}) {
  return {
    found: true,
    extracted: {
      authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
      amount: '2000',
      log_index: 3,
      payer: buyer.address.toLowerCase(),
      payee: PAYEE,
      transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
    },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH, blockNumber: '0x64' },
    payment_block: paymentBlock(),
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
    ...overrides,
  };
}

function liveSettlement(amount = '500', block = 110, log = 1) {
  return {
    found: true,
    transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount, log_index: log },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: REV_HASH, blockNumber: `0x${block.toString(16)}` },
    payment_block: { number: block, hash: REV_HASH, timestamp: 1_700_000_200 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
  };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-cov-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

test('public index re-exports the buyer-acceptance helpers', () => {
  assert.equal(typeof api.evaluateBuyerAcceptance, 'function');
  assert.equal(typeof api.evaluateBuyerAcceptanceOffline, 'function');
  assert.equal(typeof api.evaluateAcceptanceState, 'function');
  assert.equal(typeof api.resumsReversalChain, 'function');
  assert.equal(typeof api.recoverEip712Signer, 'function');
  assert.equal(typeof api.bindBuyerSignature, 'function');
  assert.equal(typeof api.parseBuyerAcceptanceText, 'function');
  assert.equal(typeof api.readFinalizedPayment, 'function');
  assert.equal(typeof api.readFinalizedSettlement, 'function');
  assert.equal(typeof api.readFinalizedHead, 'function');
  assert.equal(typeof api.authorizationFromReceipt, 'function');
  assert.equal(typeof api.transferFromReceipt, 'function');
  assert.equal(api.ACCEPTANCE_SCHEMA, 'chit402.buyer_acceptance.v1');
  assert.equal(api.BUYER_ACCEPTANCE_BASE_CHAIN_ID, 8453);
  assert.equal(api.ISSUER_ACCEPTANCE_TYP, 'chit402-buyer-acceptance+jwt');
  assert.equal(api.ACCEPTANCE_OFFLINE_LABEL, 'ACCEPTANCE_SIGNED_NOT_CHAIN_CHECKED');
});

test('canonical helpers cover numbers, bigints, windows, and digest stripping', () => {
  assert.equal(engine.canonicalHex32(12), null);
  assert.equal(engine.canonicalHex32('not-hex'), null);
  assert.equal(engine.canonicalBytes32('zz'), null);
  assert.equal(engine.isZeroDigest('zz'), true);
  assert.equal(engine.canonicalTxHash(TX.toUpperCase().replace('0X', '0x')), TX);
  assert.equal(engine.canonicalLogIndex(0), 0);
  assert.equal(engine.canonicalLogIndex(1.5), null);
  assert.equal(engine.canonicalLogIndex('01'), null);
  assert.equal(engine.canonicalAmount(7), '7');
  assert.equal(engine.canonicalAmount(7n), '7');
  assert.equal(engine.canonicalAmount(-1n), null);
  assert.equal(engine.canonicalAmount(''), null);
  assert.equal(engine.canonicalPaymentRef(null), null);
  assert.equal(engine.canonicalPaymentRef({ tx_hash: TX, log_index: '3' }).log_index, 3);
  assert.equal(engine.receiptRefFromJws(null), null);
  assert.equal(engine.offerWindowFromReceipt({ acceptance_window_s: 4 }), 4);
  assert.equal(engine.offerWindowFromReceipt({ offer: { offer_window_s: 5 } }), 5);
  assert.equal(engine.offerWindowFromReceipt({ offer_window_s: 'x' }), null);
  const row = { b: 2, a: 1, issuer_jws: 'x', row_digest: 'y', finalized_block: { n: 1 }, received_at: 't' };
  assert.equal(engine.canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
  assert.equal(engine.canonicalJson([2, 1]), '[2,1]');
  assert.equal(engine.signedDigestOf(row), sha256('{"a":1,"b":2}'));
  assert.equal(engine.rowDigestOf({ row_digest: 'ab'.repeat(32) }), 'ab'.repeat(32));
  assert.equal(engine.findRowByDigest([{ row_digest: 'ab'.repeat(32) }], 'ab'.repeat(32)).row_digest, 'ab'.repeat(32));
  assert.equal(engine.findRowByDigest([], 'zz'), null);
  assert.equal(engine.parseBuyerAcceptanceText(12).ok, false);
  assert.equal(engine.parseBuyerAcceptanceText('{"a":1,"a":2}').ok, false);
});

test('EIP-712 bind succeeds for the payment authorizer and fails for a missing signature', async () => {
  const typed = engine.acceptanceTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: 1,
    row_nonce: '11'.repeat(32),
  });
  const sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  const bound = engine.bindBuyerSignature({
    domain: engine.ACCEPTANCE_DOMAIN,
    types: engine.ACCEPTANCE_TYPES,
    message: typed,
    buyerSig: sig,
    claimedSigner: buyer.address,
    authorizer: buyer.address,
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.signer, buyer.address.toLowerCase());
  assert.equal(engine.recoverEip712Signer(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed, null).ok, false);
  const disputeTyped = engine.disputeTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: 'aa'.repeat(32),
    reason: 'wrong_model',
    row_nonce: '12'.repeat(32),
  });
  assert.equal(disputeTyped.evidence_digest, `0x${'00'.repeat(32)}`);
  const resolutionTyped = engine.resolutionTypedMessage({
    points_to: 'aa'.repeat(32),
    resolution: 'upheld',
    evidence_digest: '44'.repeat(32),
  });
  assert.equal(resolutionTyped.schema, engine.RESOLUTION_SCHEMA);
  assert.equal(resolutionTyped.row_nonce, `0x${'00'.repeat(32)}`);
});

test('issuer attestation rejects a bad typ, missing kid, claim mismatch, and untrusted history window', async () => {
  const row = await acceptanceRow();
  const badTyp = { ...row, issuer_jws: signIssuer({
    schema: row.schema, agent_id: row.agent_id, row_digest: row.row_digest, received_at: row.received_at, attests: 'issuer_receive_time',
  }, 'chit402-receipt+jwt') };
  assert.equal((await verify([badTyp])).exit_code, 1);

  const noKid = { ...row, issuer_jws: 'aaa.bbb.ccc' };
  assert.equal((await verify([noKid])).reason, 'issuer_jws_invalid');

  const agent = { ...row };
  agent.issuer_jws = signIssuer({
    schema: row.schema, agent_id: 99, row_digest: row.row_digest, received_at: row.received_at, attests: 'issuer_receive_time',
  });
  assert.equal((await verify([agent])).reason, 'issuer_claim_mismatch');

  const when = { ...row };
  when.issuer_jws = signIssuer({
    schema: row.schema, agent_id: row.agent_id, row_digest: row.row_digest, received_at: 'other', attests: 'issuer_receive_time',
  });
  assert.equal((await verify([when])).reason, 'issuer_claim_mismatch');

  const attests = { ...row };
  attests.issuer_jws = signIssuer({
    schema: row.schema, agent_id: row.agent_id, row_digest: row.row_digest, received_at: row.received_at, attests: 'other',
  });
  assert.equal((await verify([attests])).reason, 'issuer_claim_mismatch');

  const schema = { ...row };
  schema.issuer_jws = signIssuer({
    schema: engine.DISPUTE_SCHEMA, agent_id: row.agent_id, row_digest: row.row_digest, received_at: row.received_at, attests: 'issuer_receive_time',
  });
  assert.equal((await verify([schema])).reason, 'issuer_claim_mismatch');

  const jwksOnly = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    jwks: { keys: [issuer.publicJwk] },
    trustedKids: [issuer.kid],
  });
  assert.equal(jwksOnly.exit_code, 0, JSON.stringify(jwksOnly));
});

test('row validators reject a missing window, remaining_owed, dispute links, and resolution target', async () => {
  const accepted = await acceptanceRow();
  const badWindow = { ...accepted, window_s: 'nope' };
  badWindow.row_digest = engine.signedDigestOf(badWindow);
  badWindow.issuer_jws = signIssuer({
    schema: badWindow.schema, agent_id: badWindow.agent_id, row_digest: badWindow.row_digest, received_at: badWindow.received_at, attests: 'issuer_receive_time',
  });
  assert.equal((await verify([badWindow])).reason, 'invalid_window_s');

  const noSigner = { ...accepted };
  delete noSigner.authorizationKey;
  noSigner.signer = 'not-an-address';
  noSigner.row_digest = engine.signedDigestOf(noSigner);
  noSigner.issuer_jws = signIssuer({
    schema: noSigner.schema, agent_id: noSigner.agent_id, row_digest: noSigner.row_digest, received_at: noSigner.received_at, attests: 'issuer_receive_time',
  });
  assert.equal((await verify([noSigner])).reason, 'signer_mismatch');

  const dispute = await disputeRow(accepted.row_digest);
  const otherReceipt = { ...dispute, receipt_ref: 'bb'.repeat(32) };
  otherReceipt.row_digest = engine.signedDigestOf(otherReceipt);
  otherReceipt.issuer_jws = signIssuer({
    schema: otherReceipt.schema, agent_id: otherReceipt.agent_id, row_digest: otherReceipt.row_digest, received_at: otherReceipt.received_at, attests: 'issuer_receive_time',
  });
  assert.equal((await verify([accepted, otherReceipt])).exit_code, 1);

  const cross = await disputeRow(accepted.row_digest, { agent_id: 8, row_nonce: '71'.repeat(32) });
  assert.equal((await verify([accepted, cross])).reason, 'points_to_cross_agent');

  const resolution = await resolutionRow('ff'.repeat(32));
  assert.equal((await verify([accepted, dispute, resolution])).reason, 'points_to_unknown');

  const crossRes = await resolutionRow(dispute.row_digest, { agent_id: 8, row_nonce: '72'.repeat(32) });
  assert.equal((await verify([accepted, dispute, crossRes])).reason, 'points_to_cross_agent');

  const rev = reversalRow(accepted.row_digest, { remaining_owed: 'nope' });
  assert.equal((await verify([accepted, rev])).reason, 'invalid_remaining_owed');

  const orphan = reversalRow('ee'.repeat(32));
  assert.equal((await verify([accepted, orphan])).reason, 'points_to_unknown');

  const first = reversalRow(accepted.row_digest);
  const otherTarget = reversalRow(dispute.row_digest, {
    continues_from: first.row_digest,
    tx_hash: `0x${'ef'.repeat(32)}`,
    log_index: 2,
    block_number: 111,
    row_nonce: '73'.repeat(32),
  });
  const mismatch = await verify([accepted, dispute, first, otherTarget]);
  assert.equal(mismatch.exit_code, 1);
});

test('empty books stay unaccepted, shortfall rows reverse, and same-block later logs settle', async () => {
  const empty = await verify([]);
  assert.equal(empty.exit_code, 0);
  assert.equal(empty.evaluations[0].state, 'unaccepted');
  assert.equal(empty.evaluations[0].accepted, false);

  const accepted = await acceptanceRow();
  const shortfall = reversalRow(accepted.row_digest, { kind: 'shortfall' });
  const got = await verify([accepted, shortfall]);
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.evaluations[0].state, 'reversed');

  const later = reversalRow(accepted.row_digest, { block_number: 100, log_index: 4, row_nonce: '74'.repeat(32) });
  assert.equal((await verify([accepted, later])).exit_code, 0);
  const earlier = reversalRow(accepted.row_digest, { block_number: 100, log_index: 3, row_nonce: '75'.repeat(32) });
  assert.equal((await verify([accepted, earlier])).reason, 'reversal_before_payment');
});

test('document wrappers accept rows and reject non-object rows', async () => {
  const row = await acceptanceRow();
  const wrapped = await engine.evaluateBuyerAcceptance({
    document: { rows: [row], receipt_ref: row.receipt_ref, original_amount: '2000' },
    offline: true,
    ...trust(),
  });
  assert.equal(wrapped.exit_code, 0, JSON.stringify(wrapped));
  const bad = await engine.evaluateBuyerAcceptance({ rows: [null], offline: true, ...trust() });
  assert.equal(bad.reason, 'invalid_row_schema');
  const text = await engine.evaluateBuyerAcceptance({ rowsText: JSON.stringify([row]), offline: true, ...trust() });
  assert.equal(text.exit_code, 0, JSON.stringify(text));
  const huge = await engine.evaluateBuyerAcceptance({ rowsText: 'x'.repeat(2 * 1024 * 1024 + 2), offline: true, ...trust() });
  assert.equal(huge.reason, 'acceptance_input_limit_exceeded');
});

test('online reader fail-closed paths cover missing payment, hash, token, EOA, and settlement order', async () => {
  const row = await acceptanceRow();
  const missing = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: false,
    reader: async (req) => (req?.head_only
      ? { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }
      : { found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
    ...trust(),
  });
  assert.equal(missing.reason, 'payment_not_found');

  const hash = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: false,
    reader: async (req) => (req?.head_only
      ? { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }
      : livePayment({ receipt: { status: '0x1', blockHash: REV_HASH } })),
    ...trust(),
  });
  assert.equal(hash.reason, 'block_mismatch');

  const eoaZero = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ code: '0x0' }),
  });
  assert.equal(eoaZero.ok, true);
  const eoaEmpty = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ code: '' }),
  });
  assert.equal(eoaEmpty.ok, true);

  const thrown = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => { throw new Error('rpc'); },
  });
  assert.equal(thrown.error, 'COULD_NOT_CHECK');

  const unreadPay = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ payment_block: { number: 100 } }),
  });
  assert.equal(unreadPay.reason, 'payment_block_unreadable');

  const unreadFinal = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => livePayment({ finalized: { number: 120 } }),
  });
  assert.equal(unreadFinal.reason, 'finalized_unreadable');

  const headOk = await chain.readFinalizedHead({
    reader: async () => ({ finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
  });
  assert.equal(headOk.ok, true);

  const settleMissing = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({ found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
  });
  assert.equal(settleMissing.error, 'payment_not_found');

  const settleUnfinal = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({ ...liveSettlement(), payment_block: { number: 200, hash: REV_HASH, timestamp: 2 } }),
  });
  assert.equal(settleUnfinal.error, 'payment_not_finalized');

  const settleReverted = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({ ...liveSettlement(), status: 0 }),
  });
  assert.equal(settleReverted.error, 'payment_reverted');

  const settleIndex = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({ ...liveSettlement(), transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 9 } }),
  });
  assert.equal(settleIndex.error, 'authorization_unreadable');

  const accepted = await acceptanceRow();
  const rev = reversalRow(accepted.row_digest);
  const fromMismatch = await engine.evaluateBuyerAcceptance({
    rows: [accepted, rev],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        const snap = liveSettlement();
        snap.transfer.from = other.address.toLowerCase();
        return snap;
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(fromMismatch.reason, 'reversal_not_bound');

  const earlyOnline = await engine.evaluateBuyerAcceptance({
    rows: [accepted, reversalRow(accepted.row_digest, { block_number: 99, log_index: 1 })],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) return liveSettlement('500', 99, 1);
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(earlyOnline.reason, 'reversal_before_payment');
});

test('authorizationFromReceipt ignores removed logs, unpaired transfers, and zero amounts', () => {
  const pad = (addr) => `0x${addr.replace(/^0x/, '').padStart(64, '0')}`;
  const auth = {
    address: USDC,
    topics: ['0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5', pad(buyer.address), AUTH_NONCE],
    data: '0x',
    logIndex: '0x2',
  };
  const transfer = {
    address: USDC,
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(buyer.address), pad(PAYEE)],
    data: '0x7d0',
    logIndex: '0x3',
  };
  assert.equal(chain.authorizationFromReceipt(null, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [{ ...auth, removed: true }, transfer] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [auth] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({
    logs: [auth, { ...transfer, topics: [transfer.topics[0], pad(other.address), pad(PAYEE)] }],
  }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [auth, { ...transfer, data: '0x0' }] }, { log_index: 3 }), null);
  assert.equal(chain.authorizationFromReceipt({ logs: [{ ...auth, address: PAYEE }, transfer] }, { log_index: 3 }), null);
  assert.equal(chain.transferFromReceipt(null, { log_index: 3 }), null);
  assert.equal(chain.transferFromReceipt({ logs: [transfer] }, {}), null);
  const extracted = chain.authorizationFromReceipt({ logs: [auth, transfer] }, { log_index: 3 });
  assert.ok(extracted);
  assert.equal(extracted.amount, '2000');
  assert.equal(chain.BASE_USDC, USDC);
  assert.equal(chain.BASE_CHAIN_ID, 8453);
});

test('CLI combines acceptance rows with a receipt and with voucher evidence', async () => {
  const holder = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));
  const row = await acceptanceRow();
  const rows = writeTemp('rows.json', [row]);
  const combined = runCli([holder, '--offline', '--json', '--acceptance-rows', rows]);
  assert.equal(combined.status, 1);
  const body = JSON.parse(combined.stdout);
  assert.equal(body.exit_code, 1);
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'acceptance'), true);

  const human = runCli([holder, '--offline', '--acceptance-rows', rows]);
  assert.equal(human.status, 1);
  assert.match(human.stdout, /INVALID/);

  const voucher = writeTemp('voucher.json', { schema: 'chit402.voucher_evidence.v1', rows: [] });
  const both = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--acceptance-rows', rows]);
  assert.equal(both.status, 1);
  const bothBody = JSON.parse(both.stdout);
  assert.equal(bothBody.exit_code, 1);
  assert.equal(bothBody.acceptance.exit_code, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(bothBody, 'voucher_evidence'), true);
});

test('CLI help, human output, and standalone JSON stay opt-in', async () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--acceptance-rows <file>/);

  const bad = writeTemp('bad.json', '{');
  const human = runCli(['--offline', '--acceptance-rows', bad]);
  assert.equal(human.status, 1);
  assert.match(human.stdout, /INVALID/);

  const row = await acceptanceRow();
  const file = writeTemp('rows.json', { acceptance_rows: [row] });
  const json = runCli(['--offline', '--json', '--acceptance-rows', file]);
  assert.equal(json.status, 1);
  const body = JSON.parse(json.stdout);
  assert.equal(body.acceptance.exit_code, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'acceptance'), true);
});

test('evaluateAcceptanceState keeps timeout false when a dispute exists even after T', () => {
  const timed = engine.evaluateAcceptanceState([{
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    row_digest: 'd9'.repeat(32),
  }], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    offer_window_s: 10,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 2000 },
  });
  assert.equal(timed.state, 'disputed');
  assert.equal(timed.accepted, false);
  assert.equal(timed.timed_out_released, false);

  const accepted = engine.evaluateAcceptanceState([{
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    amount: '2000',
    row_digest: 'a1'.repeat(32),
  }], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    offer_window_s: 10,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 2000 },
    original_amount: '2000',
  });
  assert.equal(accepted.state, 'accepted');
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.timed_out_released, false);
});
