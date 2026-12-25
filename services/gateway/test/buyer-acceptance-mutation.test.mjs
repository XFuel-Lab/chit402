/**
 * Assertion-dense coverage for buyer acceptance validators, chain reader,
 * store guards, and evaluator branches.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'buyer-acceptance-mutation-'));
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.X402_ENABLED = 'true';
process.env.X402_METER_V1 = 'true';
process.env.X402_PAY_TO = '0xBasetreasury';
process.env.X402_NETWORK = 'base';
process.env.X402_USDC_PRICE_DEFAULT = '2000';
process.env.TASK_STORE_PERSIST = 'true';
process.env.TASK_STORE_DIR = path.join(tmp, 'tasks');
process.env.AGENTS_DIR = path.join(tmp, 'agents');
process.env.NODE_ENV = 'test';
process.env.RECEIPT_SIGNING_SECRET = 'test-buyer-acceptance-mutation-secret';
delete process.env.CHIT_BUYER_ACCEPTANCE_ENABLED;
process.env.OPS_ADMIN_TOKEN = 'test-buyer-acceptance-ops';

const { createApp } = await import('../src/server.js');
const flags = await import('../src/x402-flags.js');
const engine = await import('../src/buyer-acceptance.js');
const store = await import('../src/buyer-acceptance-store.js');
const chain = await import('../src/buyer-acceptance-chain.js');
const api = await import('../src/buyer-acceptance-api.js');
const { signJws, initIssuerKey } = await import('../src/issuer-key.js');

const FLAG = 'CHIT_BUYER_ACCEPTANCE_ENABLED';
const TX = `0x${'ab'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const buyer = new ethers.Wallet(`0x${'77'.repeat(32)}`);

let server;
let base;
let app;
let identity;

function storeOpts() {
  return { env: process.env, ledgerDir: process.env.AGENTS_DIR };
}

async function json(res) {
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null };
}

function installReader(overrides = {}) {
  const reader = async (req) => {
    if (overrides.failRpc) return { rpc_error: true };
    if (req?.head_only) {
      return { finalized: { number: 120, hash: `0x${'55'.repeat(32)}`, timestamp: 1_700_000_400 } };
    }
    return {
      found: overrides.found !== false,
      extracted: {
        authorizationKey: {
          chainId: 8453,
          token: overrides.token || USDC,
          authorizer: buyer.address.toLowerCase(),
          nonce: AUTH_NONCE,
        },
        amount: overrides.amount || '2000',
        payee: `0x${'22'.repeat(20)}`,
      },
      transfer: {
        token: overrides.token || USDC,
        from: `0x${'22'.repeat(20)}`,
        to: buyer.address.toLowerCase(),
        amount: overrides.amount || '2000',
        log_index: req.log_index,
      },
      code: overrides.code || '0x',
      status: 1,
      receipt: { status: '0x1', blockHash: `0x${'44'.repeat(32)}` },
      payment_block: {
        number: overrides.paymentNumber || 100,
        hash: `0x${'44'.repeat(32)}`,
        timestamp: 1_700_000_000,
      },
      finalized: { number: 120, hash: `0x${'55'.repeat(32)}`, timestamp: 1_700_000_400 },
    };
  };
  chain.setBuyerAcceptanceChainReaderForTests(reader);
  if (app) app.locals.buyerAcceptanceChainReader = reader;
}

before(async () => {
  initIssuerKey();
  app = await createApp();
  identity = app.locals.__test.agentRegistry.allocate({ taskId: 'buyer-accept-mutation' });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  chain.clearBuyerAcceptanceChainReaderForTests();
  delete process.env[FLAG];
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  delete process.env[FLAG];
  installReader();
  store.resetBuyerAcceptanceStoreOpenCount();
  fs.rmSync(path.join(process.env.AGENTS_DIR, 'buyer-acceptance'), { recursive: true, force: true });
});

test('flag helper rejects every non-1 spelling and store refuses writes while off', () => {
  assert.strictEqual(flags.buyerAcceptanceEnabled(undefined), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({}), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: '' }), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: '1 ' }), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: '01' }), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: 'true' }), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: 'yes' }), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: '2' }), false);
  assert.strictEqual(flags.buyerAcceptanceEnabled({ [FLAG]: '1' }), true);
  const refused = store.appendBuyerAcceptanceRow(1, { schema: 'x' }, storeOpts());
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.status, 404);
  assert.strictEqual(store.buyerAcceptanceStoreOpenCount(), 0);
  assert.deepEqual(store.readAllBuyerAcceptanceRows(storeOpts()), []);
  assert.strictEqual(store.buyerAcceptanceStoreOpenCount(), 0);
});

test('validators pin every required field and ignore caller chain snapshots', () => {
  const stripped = engine.ignoreCallerChain({ chain: { finalized: true }, outcome: 'accept' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(stripped, 'chain'), false);
  assert.strictEqual(stripped.outcome, 'accept');

  const missingJws = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 1 },
    received_digest: '33'.repeat(32),
    signed_at: 1,
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
    chain: { finalized: true },
  });
  assert.strictEqual(missingJws.ok, false);
  assert.strictEqual(missingJws.error, 'receipt_jws_required');

  const mismatch = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_jws: 'abc',
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 1 },
    received_digest: '33'.repeat(32),
    signed_at: 1,
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
  });
  assert.strictEqual(mismatch.error, 'receipt_ref_mismatch');

  const badPay = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_jws: 'abc',
    receipt_ref: engine.receiptRefFromJws('abc'),
    payment_ref: { chain_id: 1, tx_hash: TX, log_index: 1 },
    received_digest: '33'.repeat(32),
    signed_at: 1,
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
  });
  assert.strictEqual(badPay.error, 'invalid_payment_ref');

  const badWindow = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_jws: 'abc',
    receipt_ref: engine.receiptRefFromJws('abc'),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 1 },
    received_digest: '33'.repeat(32),
    signed_at: 1,
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
    window_s: -1,
  });
  assert.strictEqual(badWindow.error, 'invalid_window_s');

  const dispute = engine.validateDisputeInput({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 1 },
    points_to: 'aa'.repeat(32),
    reason: 'double_charge',
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
    evidence_digest: '00'.repeat(32),
  });
  assert.strictEqual(dispute.error, 'invalid_evidence_digest');

  const resolution = engine.validateResolutionInput({
    points_to: 'aa'.repeat(32),
    resolution: 'maybe',
    evidence_digest: '13'.repeat(32),
  });
  assert.strictEqual(resolution.error, 'invalid_resolution');

  const noEvidence = engine.validateResolutionInput({
    points_to: 'aa'.repeat(32),
    resolution: 'upheld',
  });
  assert.strictEqual(noEvidence.error, 'evidence_required');

  const reversal = engine.validateReversalInput({
    points_to: 'aa'.repeat(32),
    kind: 'refund',
    amount: '1',
    tx_hash: TX,
    log_index: 0,
  });
  assert.strictEqual(reversal.error, 'invalid_kind');

  const noTx = engine.validateReversalInput({
    points_to: 'aa'.repeat(32),
    kind: 'reversal',
    amount: '1',
  });
  assert.strictEqual(noTx.error, 'invalid_chain_evidence');
});

test('chain reader fails closed on missing payment, bad hashes, and unsupported chain', async () => {
  const bad = await chain.readFinalizedPayment({ tx_hash: 'nope', log_index: 0 }, { reader: async () => ({}) });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'invalid_payment_ref');

  const chainBad = await chain.readFinalizedPayment({ chain_id: 1, tx_hash: TX, log_index: 0 }, { reader: async () => ({}) });
  assert.strictEqual(chainBad.error, 'chain_not_supported');

  const missing = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 0 }, {
    reader: async () => ({
      found: false,
      finalized: { number: 10, hash: `0x${'55'.repeat(32)}`, timestamp: 1 },
    }),
  });
  assert.strictEqual(missing.error, 'payment_not_found');

  const unread = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 0 }, {
    reader: async () => ({ found: true, finalized: { number: 10 } }),
  });
  assert.strictEqual(unread.status, 502);
  assert.strictEqual(unread.error, 'COULD_NOT_CHECK');

  const thrown = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 0 }, {
    reader: async () => { throw new Error('down'); },
  });
  assert.strictEqual(thrown.status, 502);

  const head = await chain.readFinalizedHead({
    reader: async () => ({ finalized: { number: 9, hash: `0x${'55'.repeat(32)}`, timestamp: 3 } }),
  });
  assert.strictEqual(head.ok, true);
  assert.strictEqual(head.finalized_block.number, 9);

  const settle = await chain.readFinalizedSettlement({
    tx_hash: TX,
    log_index: 0,
    block_number: 99,
  }, {
    reader: async () => ({
      found: true,
      extracted: {
        authorizationKey: {
          chainId: 8453,
          token: USDC,
          authorizer: buyer.address.toLowerCase(),
          nonce: AUTH_NONCE,
        },
        amount: '7',
      },
      code: '0x',
      status: 1,
      transfer: {
        token: USDC,
        from: `0x${'22'.repeat(20)}`,
        to: buyer.address.toLowerCase(),
        amount: '7',
        log_index: 0,
      },
      payment_block: { number: 100, hash: `0x${'44'.repeat(32)}`, timestamp: 1 },
      finalized: { number: 120, hash: `0x${'55'.repeat(32)}`, timestamp: 2 },
    }),
  });
  assert.strictEqual(settle.error, 'block_mismatch');
});

test('evaluator cites dispute, acceptance, reversal, and rejected resolution paths', () => {
  const acceptance = {
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    row_digest: 'a1'.repeat(32),
    amount: '2000',
    window_mismatch: true,
    finalized_block: { number: 120, hash: `0x${'55'.repeat(32)}` },
  };
  const accepted = engine.evaluateAcceptanceState([acceptance], {
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
    original_amount: '2000',
  });
  assert.strictEqual(accepted.state, 'accepted');
  assert.strictEqual(accepted.window_mismatch, true);
  assert.ok(accepted.counted_row_digests.includes('a1'.repeat(32)));

  const dispute = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
    points_to: acceptance.row_digest,
    row_digest: 'd1'.repeat(32),
  };
  const disputed = engine.evaluateAcceptanceState([acceptance, dispute], {
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
    offer_window_s: 1,
    payment_block: { timestamp: 1 },
    finalized_block: { number: 200, hash: `0x${'55'.repeat(32)}`, timestamp: 100 },
  });
  assert.strictEqual(disputed.state, 'disputed');
  assert.strictEqual(disputed.release_stopped, true);
  assert.strictEqual(disputed.timed_out_released, false);

  const rejected = {
    schema: engine.RESOLUTION_SCHEMA,
    points_to: dispute.row_digest,
    resolution: 'rejected',
    row_digest: 'r1'.repeat(32),
  };
  const released = engine.evaluateAcceptanceState([acceptance, dispute, rejected], {
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
  });
  assert.strictEqual(released.state, 'accepted');

  const upheld = { ...rejected, resolution: 'upheld', row_digest: 'r2'.repeat(32) };
  const still = engine.evaluateAcceptanceState([acceptance, dispute, upheld], {
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
  });
  assert.strictEqual(still.state, 'disputed');

  const reversal = {
    schema: engine.REVERSAL_SCHEMA,
    points_to: acceptance.row_digest,
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
    amount: '2000',
    block_number: 130,
    log_index: 1,
    row_digest: 'v1'.repeat(32),
  };
  const reversed = engine.evaluateAcceptanceState([acceptance, reversal], {
    receipt_ref: acceptance.receipt_ref,
    payment_ref: acceptance.payment_ref,
    original_amount: '2000',
  });
  assert.strictEqual(reversed.state, 'reversed');
  assert.strictEqual(reversed.remaining_owed, '0');
});

test('route rejects receipt mismatch, amount mismatch, and missing possession on GET', async () => {
  process.env[FLAG] = '1';
  installReader();
  initIssuerKey();
  const jws = signJws({ payment: { ref: TX }, task_id: 'm1' }).jws;
  const receiptRef = engine.receiptRefFromJws(jws);
  const fields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    signed_at: 10,
    row_nonce: '19'.repeat(32),
  };
  const sig = await buyer.signTypedData(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage(fields),
  );
  const mismatch = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      receipt_jws: jws,
      ...fields,
      payment_ref: { chain_id: 8453, tx_hash: `0x${'00'.repeat(32)}`, log_index: 3 },
      outcome: 'accept',
      buyer_sig: sig,
    }),
  }));
  assert.strictEqual(mismatch.status, 400);
  assert.strictEqual(mismatch.body.error, 'payment_ref_mismatch');

  const written = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      receipt_jws: jws,
      ...fields,
      outcome: 'accept',
      buyer_sig: sig,
    }),
  }));
  assert.strictEqual(written.status, 200, written.text);

  const amountMismatch = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPS_ADMIN_TOKEN}` },
    body: JSON.stringify({
      session: identity.session,
      points_to: written.body.row.row_digest,
      kind: 'reversal',
      amount: '1',
      tx_hash: `0x${'cd'.repeat(32)}`,
      log_index: 1,
    }),
  }));
  assert.strictEqual(amountMismatch.status, 400);
  assert.strictEqual(amountMismatch.body.error, 'amount_mismatch');

  const noGet = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`));
  assert.strictEqual(noGet.status, 401);

  const verified = api.verifyCarriedReceipt(jws);
  assert.strictEqual(verified.ok, true);
  assert.strictEqual(verified.receipt_ref, receiptRef);
  const badReceipt = api.verifyCarriedReceipt('not-a-jws');
  assert.strictEqual(badReceipt.ok, false);
});

test('store writes only when flag is 1 and invalid agent ids never create a file', () => {
  process.env[FLAG] = '1';
  const bad = store.appendBuyerAcceptanceRow('01', { schema: engine.ACCEPTANCE_SCHEMA }, storeOpts());
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, 'invalid_agent_id');
  const ok = store.appendBuyerAcceptanceRow(identity.agent_id, {
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: identity.agent_id,
  }, storeOpts());
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()).length, 1);
  assert.strictEqual(store.buyerAcceptanceFileExists(identity.agent_id, storeOpts()), true);
  const projected = engine.projectAcceptanceBookFields(
    store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()),
    { row_count: 1 },
  );
  assert.strictEqual(projected.acceptance_rows.length, 1);
  assert.strictEqual(projected.acceptance_summary.row_count, 1);
});
