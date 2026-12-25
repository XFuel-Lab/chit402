/**
 * Assertion-dense guards for buyer acceptance store, chain, engine, API,
 * and flag-off route behavior.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'buyer-acceptance-survivors-'));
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
process.env.RECEIPT_SIGNING_SECRET = 'test-buyer-acceptance-survivors-secret';
process.env.OPS_ADMIN_TOKEN = 'test-buyer-acceptance-ops';
delete process.env.CHIT_BUYER_ACCEPTANCE_ENABLED;

const { createApp } = await import('../src/server.js');
const engine = await import('../src/buyer-acceptance.js');
const store = await import('../src/buyer-acceptance-store.js');
const chain = await import('../src/buyer-acceptance-chain.js');
const api = await import('../src/buyer-acceptance-api.js');
const { signJws, initIssuerKey } = await import('../src/issuer-key.js');

const FLAG = 'CHIT_BUYER_ACCEPTANCE_ENABLED';
const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const buyer = new ethers.Wallet(`0x${'77'.repeat(32)}`);
const other = new ethers.Wallet(`0x${'88'.repeat(32)}`);

let server;
let base;
let app;
let identity;
let otherIdentity;
let live;

function storeOpts() {
  return { env: process.env, ledgerDir: process.env.AGENTS_DIR };
}

async function json(res) {
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
}

function liveState(overrides = {}) {
  return {
    amount: '2000',
    code: '0x',
    status: 1,
    auth: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
    ...overrides,
  };
}

function installReader() {
  const reader = async (req) => {
    if (req?.head_only) return { finalized: live.finalized };
    const tx = String(req?.tx_hash || '').toLowerCase();
    const reversing = tx === TX_REV;
    const payment_block = reversing
      ? { number: 110, hash: REV_HASH, timestamp: 1_700_000_200 }
      : live.payment_block;
    const amount = reversing ? '500' : live.amount;
    return {
      found: true,
      extracted: {
        authorizationKey: live.auth,
        amount,
        payee: PAYEE,
      },
      transfer: {
        token: USDC,
        from: reversing ? PAYEE : live.auth.authorizer,
        to: reversing ? live.auth.authorizer : PAYEE,
        amount,
        log_index: req.log_index,
      },
      code: live.code,
      status: live.status,
      receipt: { status: live.status === 1 ? '0x1' : '0x0', blockHash: payment_block.hash },
      payment_block,
      finalized: live.finalized,
    };
  };
  chain.setBuyerAcceptanceChainReaderForTests(reader);
  if (app) app.locals.buyerAcceptanceChainReader = reader;
}

function receiptJws(ref = `base:${TX}`) {
  initIssuerKey();
  return signJws({
    task_id: 'survivor-1',
    payment: { ref, rail: 'usdc', amount: '2000' },
  }, { typ: 'chit402-receipt+jwt' }).jws;
}

async function signedAcceptance(overrides = {}) {
  const jws = overrides.receipt_jws || receiptJws(overrides.paymentRef);
  const receiptRef = engine.receiptRefFromJws(jws);
  const fields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    signed_at: 1_700_000_100,
    row_nonce: overrides.row_nonce || '11'.repeat(32),
    window_s: overrides.window_s,
  };
  const typed = engine.acceptanceTypedMessage({
    ...fields,
    window_s: fields.window_s == null ? null : fields.window_s,
  });
  const wallet = overrides.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return {
    session: identity.session,
    receipt_jws: jws,
    ...fields,
    outcome: 'accept',
    buyer_sig,
    signer: wallet.address,
    ...(fields.window_s != null ? { window_s: fields.window_s } : {}),
  };
}

function authLog(authorizer, nonce, index, extra = {}) {
  return {
    address: extra.address || USDC,
    removed: extra.removed === true,
    topics: [
      ethers.id('AuthorizationUsed(address,bytes32)'),
      `0x${'0'.repeat(24)}${authorizer.slice(2)}`,
      nonce,
    ],
    data: '0x',
    logIndex: index,
  };
}

function transferLog(from, to, amountHex, index, extra = {}) {
  return {
    address: extra.address || USDC,
    removed: extra.removed === true,
    topics: [
      ethers.id('Transfer(address,address,uint256)'),
      `0x${'0'.repeat(24)}${from.slice(2)}`,
      `0x${'0'.repeat(24)}${to.slice(2)}`,
    ],
    data: amountHex,
    logIndex: index,
  };
}

before(async () => {
  initIssuerKey();
  app = await createApp();
  identity = app.locals.__test.agentRegistry.allocate({ taskId: 'buyer-accept-survivors' });
  otherIdentity = app.locals.__test.agentRegistry.allocate({ taskId: 'buyer-accept-survivors-other' });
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
  live = liveState();
  installReader();
  store.resetBuyerAcceptanceStoreOpenCount();
  fs.rmSync(path.join(process.env.AGENTS_DIR, 'buyer-acceptance'), { recursive: true, force: true });
});

test('store invalid agent ids return empty reads and structured append rejection', () => {
  process.env[FLAG] = '1';
  assert.deepEqual(store.readBuyerAcceptanceRows('nope', storeOpts()), []);
  assert.deepEqual(store.readBuyerAcceptanceRows('01', storeOpts()), []);
  const dir = path.join(process.env.AGENTS_DIR, 'buyer-acceptance');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore-me\n');
  fs.writeFileSync(path.join(dir, `${identity.agent_id}xxxxxx`), `${JSON.stringify({ schema: engine.ACCEPTANCE_SCHEMA, agent_id: 99 })}\n`);
  fs.writeFileSync(path.join(dir, `${identity.agent_id}.jsonl`), `${JSON.stringify({ schema: engine.ACCEPTANCE_SCHEMA, agent_id: identity.agent_id })}\n`);
  const all = store.readAllBuyerAcceptanceRows(storeOpts());
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].agent_id, identity.agent_id);
  const bad = store.appendBuyerAcceptanceRow('bad-id', { schema: engine.ACCEPTANCE_SCHEMA }, storeOpts());
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.error, 'invalid_agent_id');
});

function extractAuth(receipt, paymentRef) {
  let extracted = 'unset';
  assert.doesNotThrow(() => {
    extracted = chain.authorizationFromReceipt(receipt, paymentRef);
  });
  return extracted;
}

test('authorizationFromReceipt rejects removed logs, short nonce, missing auth, and wantIndex mismatch', () => {
  const authorizer = buyer.address.toLowerCase();
  const good = {
    logs: [
      authLog(authorizer, AUTH_NONCE, '0x2'),
      transferLog(authorizer, PAYEE, '0x7d0', '0x3'),
    ],
  };
  assert.ok(extractAuth(good, { log_index: 3 }));

  const removed = {
    logs: [
      authLog(authorizer, AUTH_NONCE, '0x2', { removed: true }),
      transferLog(authorizer, PAYEE, '0x7d0', '0x3'),
    ],
  };
  assert.strictEqual(extractAuth(removed, { log_index: 3 }), null);

  const shortNonce = {
    logs: [
      authLog(authorizer, '0x22', '0x2'),
      transferLog(authorizer, PAYEE, '0x7d0', '0x3'),
    ],
  };
  assert.strictEqual(extractAuth(shortNonce, { log_index: 3 }), null);

  const missingAuth = {
    logs: [transferLog(authorizer, PAYEE, '0x7d0', '0x3')],
  };
  assert.strictEqual(extractAuth(missingAuth, { log_index: 3 }), null);

  assert.strictEqual(extractAuth(good, { log_index: 9 }), null);

  const otherToken = {
    logs: [
      authLog(authorizer, AUTH_NONCE, '0x2', { address: `0x${'11'.repeat(20)}` }),
      transferLog(authorizer, PAYEE, '0x7d0', '0x3', { address: `0x${'11'.repeat(20)}` }),
    ],
  };
  assert.strictEqual(extractAuth(otherToken, { log_index: 3 }), null);

  const batched = {
    logs: [
      authLog(authorizer, AUTH_NONCE, '0x2'),
      transferLog(other.address.toLowerCase(), PAYEE, '0x7d0', '0x3'),
      authLog(other.address.toLowerCase(), `0x${'33'.repeat(32)}`, '0x4'),
      transferLog(other.address.toLowerCase(), PAYEE, '0x10', '0x5'),
    ],
  };
  assert.strictEqual(extractAuth(batched, { log_index: 3 }), null);
  const paired = extractAuth(batched, { log_index: 5 });
  assert.ok(paired);
  assert.strictEqual(paired.authorizationKey.authorizer, other.address.toLowerCase());
  assert.strictEqual(paired.amount, '16');
});

test('readFinalizedPayment rejects missing logIndex, bad hashes, missing key, null code, revert, and hash mismatch', async () => {
  const missingIndex = await chain.readFinalizedPayment({ tx_hash: TX }, { reader: async () => ({}) });
  assert.strictEqual(missingIndex.error, 'invalid_payment_ref');

  const badFinal = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      status: 1,
      finalized: { number: 120, hash: 'nope', timestamp: 1 },
      payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
    }),
  });
  assert.strictEqual(badFinal.status, 502);
  assert.strictEqual(badFinal.error, 'COULD_NOT_CHECK');

  let missingKey;
  await assert.doesNotReject(async () => {
    missingKey = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
      reader: async () => ({
        found: true,
        status: 1,
        extracted: { amount: '2000' },
        code: '0x',
        payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
        finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
      }),
    });
  });
  assert.strictEqual(missingKey.status, 400);
  assert.strictEqual(missingKey.error, 'authorization_unreadable');

  const nullCode = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      status: 1,
      extracted: {
        authorizationKey: {
          chainId: 8453,
          token: USDC,
          authorizer: buyer.address.toLowerCase(),
          nonce: AUTH_NONCE,
        },
        amount: '2000',
      },
      code: null,
      payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
    }),
  });
  assert.strictEqual(nullCode.status, 502);
  assert.strictEqual(nullCode.error, 'COULD_NOT_CHECK');

  const reverted = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      status: '0x0',
      extracted: {
        authorizationKey: {
          chainId: 8453,
          token: USDC,
          authorizer: buyer.address.toLowerCase(),
          nonce: AUTH_NONCE,
        },
        amount: '2000',
      },
      code: '0x',
      payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
    }),
  });
  assert.strictEqual(reverted.error, 'payment_reverted');

  const hashMismatch = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      status: 1,
      receipt: { status: '0x1', blockHash: REV_HASH },
      extracted: {
        authorizationKey: {
          chainId: 8453,
          token: USDC,
          authorizer: buyer.address.toLowerCase(),
          nonce: AUTH_NONCE,
        },
        amount: '2000',
      },
      code: '0x',
      payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
    }),
  });
  assert.strictEqual(hashMismatch.error, 'block_mismatch');
});

test('readFinalizedSettlement rejects a bad block hash and accepts a plain USDC refund transfer', async () => {
  const badHash = await chain.readFinalizedSettlement({
    tx_hash: TX_REV,
    log_index: 1,
    block_hash: BLOCK_HASH,
  }, {
    reader: async () => ({
      found: true,
      status: 1,
      transfer: {
        token: USDC,
        from: PAYEE,
        to: buyer.address.toLowerCase(),
        amount: '500',
        log_index: 1,
      },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(badHash.error, 'block_mismatch');

  const refund = await chain.readFinalizedSettlement({
    tx_hash: TX_REV,
    log_index: 1,
    block_number: 110,
    block_hash: REV_HASH,
  }, {
    reader: async () => ({
      found: true,
      status: '0x1',
      receipt: {
        status: '0x1',
        blockHash: REV_HASH,
        logs: [transferLog(PAYEE, buyer.address.toLowerCase(), '0x1f4', '0x1')],
      },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(refund.ok, true);
  assert.strictEqual(refund.amount, '500');
  assert.strictEqual(refund.transfer.from, PAYEE);
  assert.strictEqual(refund.transfer.to, buyer.address.toLowerCase());
  assert.strictEqual(refund.transfer.token, USDC);

  const zeroTransfer = await chain.readFinalizedSettlement({
    tx_hash: TX_REV,
    log_index: 1,
  }, {
    reader: async () => ({
      found: true,
      status: 1,
      transfer: {
        token: USDC,
        from: PAYEE,
        to: buyer.address.toLowerCase(),
        amount: '0',
        log_index: 1,
      },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(zeroTransfer.ok, false);
  assert.strictEqual(zeroTransfer.error, 'authorization_unreadable');

  const foreignToken = await chain.readFinalizedSettlement({
    tx_hash: TX_REV,
    log_index: 1,
  }, {
    reader: async () => ({
      found: true,
      status: 1,
      transfer: {
        token: `0x${'11'.repeat(20)}`,
        from: PAYEE,
        to: buyer.address.toLowerCase(),
        amount: '500',
        log_index: 1,
      },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(foreignToken.ok, false);
  assert.strictEqual(foreignToken.error, 'authorization_unreadable');
});

test('engine validators and signature helpers reject the listed illegal shapes', async () => {
  const recovered = engine.recoverEip712Signer(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage({
      receipt_ref: 'aa'.repeat(32),
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      received_digest: '33'.repeat(32),
      window_s: 0,
      signed_at: 1,
      row_nonce: '11'.repeat(32),
    }),
    `0x${'11'.repeat(65)}`,
  );
  assert.strictEqual(recovered.ok, false);
  assert.strictEqual(recovered.status, 400);
  assert.strictEqual(recovered.error, 'signer_scheme_unsupported');
  const shortSig = engine.recoverEip712Signer(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage({
      receipt_ref: 'aa'.repeat(32),
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      received_digest: '33'.repeat(32),
      window_s: 0,
      signed_at: 1,
      row_nonce: '11'.repeat(32),
    }),
    '0x1234',
  );
  assert.strictEqual(shortSig.ok, false);
  assert.strictEqual(shortSig.status, 400);
  assert.strictEqual(shortSig.error, 'signer_scheme_unsupported');
  assert.deepEqual(engine.recoverEip712Signer(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage({
      receipt_ref: 'aa'.repeat(32),
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      received_digest: '33'.repeat(32),
      window_s: 0,
      signed_at: 1,
      row_nonce: '11'.repeat(32),
    }),
    'not-a-signature',
  ), { ok: false, status: 400, error: 'signer_scheme_unsupported' });
  const signedFields = {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    window_s: null,
    signed_at: 1,
    row_nonce: '11'.repeat(32),
  };
  const goodSig = await buyer.signTypedData(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage(signedFields),
  );
  assert.deepEqual(engine.recoverEip712Signer(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage(signedFields),
    `0X${goodSig.slice(2)}`,
  ), { ok: false, status: 400, error: 'signer_scheme_unsupported' });

  const jws = 'abc';
  const missingNonce = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_jws: jws,
    receipt_ref: engine.receiptRefFromJws(jws),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    signed_at: 1,
    buyer_sig: `0x${'11'.repeat(65)}`,
  });
  assert.strictEqual(missingNonce.error, 'invalid_row_nonce');

  const missingSignedAt = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_jws: jws,
    receipt_ref: engine.receiptRefFromJws(jws),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
  });
  assert.strictEqual(missingSignedAt.error, 'invalid_signed_at');

  const nullWindow = engine.validateAcceptanceInput({
    outcome: 'accept',
    receipt_jws: jws,
    receipt_ref: engine.receiptRefFromJws(jws),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    signed_at: 1,
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
    window_s: null,
  });
  assert.strictEqual(nullWindow.ok, true);
  assert.strictEqual(nullWindow.value.window_s, null);

  const badReason = engine.validateDisputeInput({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    points_to: 'aa'.repeat(32),
    reason: 'late_delivery',
    row_nonce: '11'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
  });
  assert.strictEqual(badReason.error, 'invalid_dispute_reason');

  const zeroEvidence = engine.validateResolutionInput({
    points_to: 'aa'.repeat(32),
    resolution: 'upheld',
    evidence_digest: '00'.repeat(32),
  });
  assert.strictEqual(zeroEvidence.error, 'invalid_evidence_digest');

  const badContinue = engine.validateReversalInput({
    points_to: 'aa'.repeat(32),
    kind: 'reversal',
    amount: '1',
    tx_hash: TX,
    log_index: 0,
    continues_from: 'not-a-digest',
  });
  assert.strictEqual(badContinue.error, 'invalid_continues_from');

  const badRemaining = engine.validateReversalInput({
    points_to: 'aa'.repeat(32),
    kind: 'reversal',
    amount: '1',
    tx_hash: TX,
    log_index: 0,
    remaining_owed: '-1',
  });
  assert.strictEqual(badRemaining.error, 'invalid_remaining_owed');

  const typed = engine.acceptanceTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: '33'.repeat(32),
    window_s: 0,
    signed_at: 1,
    row_nonce: '11'.repeat(32),
  });
  const sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  const claimed = engine.bindBuyerSignature({
    domain: engine.ACCEPTANCE_DOMAIN,
    types: engine.ACCEPTANCE_TYPES,
    message: typed,
    buyerSig: sig,
    claimedSigner: other.address,
    authorizer: buyer.address,
  });
  assert.strictEqual(claimed.ok, false);
  assert.strictEqual(claimed.error, 'signer_mismatch');

  const wrongSchema = engine.decidePointsTo([{
    schema: engine.DISPUTE_SCHEMA,
    agent_id: 1,
    row_digest: 'aa'.repeat(32),
  }], 'aa'.repeat(32), { agentId: 1, schemas: [engine.ACCEPTANCE_SCHEMA] });
  assert.strictEqual(wrongSchema.error, 'points_to_unknown');

  const resum = engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '40', block_number: 10, log_index: 2, row_digest: 'b1'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '10', block_number: 10, log_index: 1, row_digest: 'a1'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '80', block_number: 11, log_index: 0, row_digest: 'c1'.repeat(32) },
  ], '100');
  assert.strictEqual(resum.ordered[0].log_index, 1);
  assert.strictEqual(resum.ordered[1].log_index, 2);
  assert.strictEqual(resum.remaining_owed, '0');
  assert.strictEqual(engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '150', block_number: 1, log_index: 0, row_digest: 'd1'.repeat(32) },
  ], '100').remaining_owed, '0');

  const projected = engine.projectAcceptanceRow({
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_jws: 'secret-jws',
    payer: '0xdead',
    outcome: 'accept',
  });
  assert.strictEqual(projected.receipt_jws, undefined);
  assert.strictEqual(projected.payer, undefined);
  assert.strictEqual(projected.outcome, 'accept');
});

test('evaluator ignores a later acceptance, keeps an earlier open dispute, and never times out while disputed', () => {
  const first = {
    schema: engine.ACCEPTANCE_SCHEMA,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    row_digest: 'a1'.repeat(32),
    amount: '2000',
    window_mismatch: false,
  };
  const second = {
    ...first,
    row_digest: 'a2'.repeat(32),
    amount: '1',
    window_mismatch: true,
  };
  const pinned = engine.evaluateAcceptanceState([first, second], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    original_amount: '0',
  });
  assert.strictEqual(pinned.state, 'accepted');
  assert.strictEqual(pinned.window_mismatch, false);
  assert.strictEqual(pinned.remaining_owed, '2000');

  const zeroReversal = engine.evaluateAcceptanceState([first, {
    schema: engine.REVERSAL_SCHEMA,
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    points_to: first.row_digest,
    amount: '0',
    block_number: 110,
    log_index: 1,
    row_digest: 'z1'.repeat(32),
  }], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    original_amount: '2000',
  });
  assert.strictEqual(zeroReversal.state, 'accepted');
  assert.strictEqual(zeroReversal.reversed, false);
  assert.strictEqual(zeroReversal.remaining_owed, '2000');

  const disputeA = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    points_to: first.row_digest,
    row_digest: 'd1'.repeat(32),
  };
  const disputeB = {
    ...disputeA,
    row_digest: 'd2'.repeat(32),
  };
  const rejectedLater = {
    schema: engine.RESOLUTION_SCHEMA,
    points_to: disputeB.row_digest,
    resolution: 'rejected',
    row_digest: 'r2'.repeat(32),
  };
  const masked = engine.evaluateAcceptanceState([first, disputeA, disputeB, rejectedLater], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    offer_window_s: 1,
    payment_block: { timestamp: 1 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 100 },
  });
  assert.strictEqual(masked.state, 'disputed');
  assert.strictEqual(masked.release_stopped, true);
  assert.strictEqual(masked.timed_out_released, false);

  const timed = engine.evaluateAcceptanceState([], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    offer_window_s: 10,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1010 },
  });
  assert.strictEqual(timed.state, 'timed_out_released');
  assert.strictEqual(timed.accepted, false);
  assert.strictEqual(timed.timed_out_released, true);

  const disputedOnly = engine.evaluateAcceptanceState([{
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    row_digest: 'd9'.repeat(32),
  }], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    offer_window_s: 10,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1010 },
  });
  assert.strictEqual(disputedOnly.state, 'disputed');
  assert.strictEqual(disputedOnly.timed_out_released, false);
  assert.strictEqual(disputedOnly.accepted, false);

  const rejectedDispute = engine.evaluateAcceptanceState([
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: first.receipt_ref,
      payment_ref: first.payment_ref,
      row_digest: 'd8'.repeat(32),
    },
    {
      schema: engine.RESOLUTION_SCHEMA,
      points_to: 'd8'.repeat(32),
      resolution: 'rejected',
      row_digest: 'r8'.repeat(32),
    },
  ], {
    receipt_ref: first.receipt_ref,
    payment_ref: first.payment_ref,
    offer_window_s: 10,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1010 },
  });
  assert.strictEqual(rejectedDispute.timed_out_released, false);
  assert.notStrictEqual(rejectedDispute.state, 'timed_out_released');
});

test('receipt verification accepts Base prefixes and rejects missing refs and bad issuer signatures', () => {
  const bare = receiptJws(TX);
  const prefixed = receiptJws(`base:${TX}`);
  const eip = receiptJws(`eip155:8453:${TX}`);
  const foreign = receiptJws(`eip155:1:${TX}`);
  const missing = signJws({ task_id: 'no-ref', payment: { rail: 'usdc' } }).jws;
  assert.strictEqual(api.verifyCarriedReceipt(bare).payment_tx, TX);
  assert.strictEqual(api.verifyCarriedReceipt(prefixed).payment_tx, TX);
  assert.strictEqual(api.verifyCarriedReceipt(eip).payment_tx, TX);
  assert.strictEqual(api.verifyCarriedReceipt(foreign).payment_tx, null);
  assert.strictEqual(api.verifyCarriedReceipt(missing).payment_tx, null);
  const parts = prefixed.split('.');
  const sig = Buffer.from(parts[2], 'base64url');
  sig[0] ^= 0xff;
  const tampered = `${parts[0]}.${parts[1]}.${sig.toString('base64url')}`;
  const bad = api.verifyCarriedReceipt(tampered);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.error, 'receipt_jws_invalid');
  assert.strictEqual(bad.claims, undefined);
});

test('API writes reject mismatched targets, require receipt JWS, and keep first acceptance immutable', async () => {
  process.env[FLAG] = '1';
  const opts = { env: process.env, ledgerDir: process.env.AGENTS_DIR, reader: async (req) => {
    if (req?.head_only) return { finalized: live.finalized };
    const tx = String(req?.tx_hash || '').toLowerCase();
    const reversing = tx === TX_REV;
    const earlier = tx === `0x${'78'.repeat(32)}`;
    return {
      found: true,
      extracted: { authorizationKey: live.auth, amount: reversing || earlier ? '500' : live.amount, payee: PAYEE },
      transfer: {
        token: USDC,
        from: reversing || earlier ? PAYEE : live.auth.authorizer,
        to: reversing || earlier ? live.auth.authorizer : PAYEE,
        amount: reversing || earlier ? '500' : live.amount,
        log_index: req.log_index,
      },
      code: '0x',
      status: 1,
      payment_block: earlier
        ? { number: 90, hash: `0x${'79'.repeat(32)}`, timestamp: 1_699_999_000 }
        : reversing
          ? { number: 110, hash: REV_HASH, timestamp: 1_700_000_200 }
          : live.payment_block,
      finalized: live.finalized,
    };
  } };

  const missingRefBody = await signedAcceptance({ paymentRef: undefined, receipt_jws: signJws({ task_id: 'x', payment: { rail: 'usdc' } }).jws });
  const missingRef = await api.writeAcceptance(identity.agent_id, missingRefBody, opts);
  assert.strictEqual(missingRef.ok, false);
  assert.strictEqual(missingRef.error, 'payment_ref_mismatch');

  const firstBody = await signedAcceptance();
  const first = await api.writeAcceptance(identity.agent_id, firstBody, opts);
  assert.strictEqual(first.ok, true, first.error);

  live.finalized = { number: 130, hash: `0x${'77'.repeat(32)}`, timestamp: 1_700_000_800 };
  const replay = await api.writeAcceptance(identity.agent_id, firstBody, opts);
  assert.strictEqual(replay.ok, true, replay.error);
  assert.strictEqual(replay.idempotent, true);

  const second = await api.writeAcceptance(identity.agent_id, await signedAcceptance({ row_nonce: '12'.repeat(32) }), opts);
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.status, 409);
  assert.strictEqual(second.error, 'acceptance_immutable');

  const disputeOnResolution = await api.writeDispute(identity.agent_id, {
    receipt_ref: first.row.receipt_ref,
    payment_ref: first.row.payment_ref,
    points_to: first.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '13'.repeat(32),
    buyer_sig: (await signedAcceptance()).buyer_sig,
  }, opts);
  assert.ok(disputeOnResolution.status === 400 || disputeOnResolution.status === 409);

  const otherTx = `0x${'34'.repeat(32)}`;
  const otherBody = await signedAcceptance({
    row_nonce: '14'.repeat(32),
    receipt_jws: receiptJws(`base:${otherTx}`),
  });
  otherBody.payment_ref = { chain_id: 8453, tx_hash: otherTx, log_index: 3 };
  otherBody.buyer_sig = await buyer.signTypedData(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage({
      receipt_ref: otherBody.receipt_ref,
      payment_ref: otherBody.payment_ref,
      received_digest: otherBody.received_digest,
      window_s: null,
      signed_at: otherBody.signed_at,
      row_nonce: otherBody.row_nonce,
    }),
  );
  const otherAccept = await api.writeAcceptance(otherIdentity.agent_id, {
    ...otherBody,
    session: otherIdentity.session,
  }, opts);
  assert.strictEqual(otherAccept.ok, true, otherAccept.error);
  const stolenAccept = await api.writeAcceptance(otherIdentity.agent_id, {
    ...(await signedAcceptance({ row_nonce: '14'.repeat(32) })),
    session: otherIdentity.session,
  }, opts);
  assert.strictEqual(stolenAccept.status, 409);
  assert.strictEqual(stolenAccept.error, 'acceptance_immutable');

  const crossFields = {
    receipt_ref: otherAccept.row.receipt_ref,
    payment_ref: otherAccept.row.payment_ref,
    points_to: otherAccept.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '15'.repeat(32),
  };
  const crossSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(crossFields),
  );
  const cross = await api.writeDispute(identity.agent_id, { ...crossFields, buyer_sig: crossSig }, opts);
  assert.strictEqual(cross.status, 409);
  assert.strictEqual(cross.error, 'points_to_cross_agent');

  const mismatchFields = {
    receipt_ref: first.row.receipt_ref,
    payment_ref: { chain_id: 8453, tx_hash: TX_REV, log_index: 1 },
    points_to: first.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '16'.repeat(32),
  };
  const mismatchSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(mismatchFields),
  );
  const mismatched = await api.writeDispute(identity.agent_id, { ...mismatchFields, buyer_sig: mismatchSig }, opts);
  assert.strictEqual(mismatched.error, 'payment_ref_mismatch');

  const receiptDispute = {
    receipt_ref: first.row.receipt_ref,
    payment_ref: first.row.payment_ref,
    points_to: first.row.receipt_ref,
    reason: 'output_missing',
    row_nonce: '17'.repeat(32),
  };
  const receiptSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(receiptDispute),
  );
  const noJws = await api.writeDispute(identity.agent_id, { ...receiptDispute, buyer_sig: receiptSig }, opts);
  assert.strictEqual(noJws.error, 'receipt_jws_required');

  const jws = receiptJws();
  const receiptRef = engine.receiptRefFromJws(jws);
  const openFields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    points_to: receiptRef,
    reason: 'output_missing',
    row_nonce: '18'.repeat(32),
  };
  const openSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(openFields),
  );
  const missingReceiptJws = await api.writeDispute(otherIdentity.agent_id, {
    ...openFields,
    buyer_sig: openSig,
  }, opts);
  assert.strictEqual(missingReceiptJws.error, 'receipt_jws_required');

  const stolen = await api.writeDispute(identity.agent_id, {
    receipt_ref: first.row.receipt_ref,
    payment_ref: first.row.payment_ref,
    points_to: first.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '19'.repeat(32),
    signer: other.address,
    buyer_sig: await other.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage({
        receipt_ref: first.row.receipt_ref,
        payment_ref: first.row.payment_ref,
        points_to: first.row.row_digest,
        reason: 'wrong_model',
        row_nonce: '19'.repeat(32),
      }),
    ),
  }, opts);
  assert.strictEqual(stolen.error, 'signer_mismatch');

  const goodDisputeFields = {
    receipt_ref: first.row.receipt_ref,
    payment_ref: first.row.payment_ref,
    points_to: first.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '1a'.repeat(32),
  };
  const goodDisputeSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(goodDisputeFields),
  );
  const disputed = await api.writeDispute(identity.agent_id, { ...goodDisputeFields, buyer_sig: goodDisputeSig }, opts);
  assert.strictEqual(disputed.ok, true, disputed.error);

  const disputeOnDispute = await api.writeDispute(identity.agent_id, {
    receipt_ref: first.row.receipt_ref,
    payment_ref: first.row.payment_ref,
    points_to: disputed.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '1e'.repeat(32),
    buyer_sig: goodDisputeSig,
  }, opts);
  assert.strictEqual(disputeOnDispute.status, 409);
  assert.strictEqual(disputeOnDispute.error, 'points_to_unknown');

  const notDispute = await api.writeResolution(identity.agent_id, {
    points_to: first.row.row_digest,
    resolution: 'rejected',
    evidence_digest: '13'.repeat(32),
  }, opts);
  assert.strictEqual(notDispute.error, 'points_to_unknown');

  const badCosig = await api.writeResolution(identity.agent_id, {
    points_to: disputed.row.row_digest,
    resolution: 'upheld',
    evidence_digest: '13'.repeat(32),
    buyer_sig: `0x${'11'.repeat(65)}`,
  }, opts);
  assert.strictEqual(badCosig.error, 'signer_scheme_unsupported');

  const notAcceptance = await api.writeReversal(identity.agent_id, {
    points_to: disputed.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
  }, opts);
  assert.strictEqual(notAcceptance.error, 'points_to_unknown');

  const self = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    kind: 'reversal',
    amount: '2000',
    tx_hash: TX,
    log_index: 3,
  }, opts);
  assert.strictEqual(self.error, 'reversal_reuses_payment');

  const firstRev = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
    row_nonce: '1b'.repeat(32),
  }, opts);
  assert.strictEqual(firstRev.ok, true, firstRev.error);

  const dup = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
    row_nonce: '1c'.repeat(32),
  }, opts);
  assert.strictEqual(dup.status, 409);
  assert.strictEqual(dup.error, 'settlement_already_recorded');
  const replayRev = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
    row_nonce: '1b'.repeat(32),
  }, opts);
  assert.strictEqual(replayRev.ok, true, replayRev.error);
  assert.strictEqual(replayRev.idempotent, true);

  const zeroRev = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    kind: 'reversal',
    amount: '0',
    tx_hash: TX_REV,
    log_index: 8,
  }, opts);
  assert.strictEqual(zeroRev.status, 400);
  assert.strictEqual(zeroRev.error, 'invalid_amount');

  const earlierRev = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: `0x${'78'.repeat(32)}`,
    log_index: 1,
  }, opts);
  assert.strictEqual(earlierRev.status, 400);
  assert.strictEqual(earlierRev.error, 'reversal_before_payment');

  const notReversalContinue = await api.writeReversal(identity.agent_id, {
    points_to: first.row.row_digest,
    continues_from: disputed.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 2,
  }, opts);
  assert.strictEqual(notReversalContinue.error, 'continues_from_unknown');

  const otherFirst = await api.writeAcceptance(otherIdentity.agent_id, {
    ...(await signedAcceptance({
      row_nonce: '1d'.repeat(32),
      receipt_jws: receiptJws(`eip155:8453:${TX}`),
    })),
    session: otherIdentity.session,
  }, opts);
  assert.strictEqual(otherFirst.status, 409);
  assert.strictEqual(otherFirst.error, 'acceptance_immutable');

  const crossContinue = await api.writeReversal(otherIdentity.agent_id, {
    points_to: otherAccept.row.row_digest,
    continues_from: firstRev.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 4,
  }, opts);
  assert.strictEqual(crossContinue.status, 409);
  assert.strictEqual(crossContinue.error, 'continues_from_cross_agent');

  const tx2 = `0x${'12'.repeat(32)}`;
  const jws2 = receiptJws(`base:${tx2}`);
  const secondBody = await signedAcceptance({ receipt_jws: jws2, row_nonce: '1f'.repeat(32) });
  secondBody.payment_ref = { chain_id: 8453, tx_hash: tx2, log_index: 3 };
  const typed2 = engine.acceptanceTypedMessage({
    receipt_ref: secondBody.receipt_ref,
    payment_ref: secondBody.payment_ref,
    received_digest: secondBody.received_digest,
    window_s: null,
    signed_at: secondBody.signed_at,
    row_nonce: secondBody.row_nonce,
  });
  secondBody.buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed2);
  const secondAccept = await api.writeAcceptance(identity.agent_id, secondBody, opts);
  assert.strictEqual(secondAccept.ok, true, secondAccept.error);
  const mismatchContinue = await api.writeReversal(identity.agent_id, {
    points_to: secondAccept.row.row_digest,
    continues_from: firstRev.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 7,
  }, opts);
  assert.strictEqual(mismatchContinue.status, 409);
  assert.strictEqual(mismatchContinue.error, 'continues_from_mismatch');
});

test('concurrent conflicting nonce writes serialize to one success and one conflict', async () => {
  process.env[FLAG] = '1';
  const opts = {
    env: process.env,
    ledgerDir: process.env.AGENTS_DIR,
    reader: async (req) => {
      if (req?.head_only) return { finalized: live.finalized };
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        found: true,
        extracted: { authorizationKey: live.auth, amount: live.amount, payee: PAYEE },
        transfer: {
          token: USDC,
          from: live.auth.authorizer,
          to: PAYEE,
          amount: live.amount,
          log_index: req.log_index,
        },
        code: '0x',
        status: 1,
        payment_block: live.payment_block,
        finalized: live.finalized,
      };
    },
  };
  const a = await signedAcceptance({ row_nonce: '31'.repeat(32) });
  const b = await signedAcceptance({
    row_nonce: '32'.repeat(32),
    receipt_jws: receiptJws(`base:${TX}`),
  });
  b.received_digest = '44'.repeat(32);
  const typed = engine.acceptanceTypedMessage({
    receipt_ref: b.receipt_ref,
    payment_ref: b.payment_ref,
    received_digest: b.received_digest,
    window_s: null,
    signed_at: b.signed_at,
    row_nonce: b.row_nonce,
  });
  b.buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  const [one, two] = await Promise.all([
    api.writeAcceptance(identity.agent_id, a, opts),
    api.writeAcceptance(identity.agent_id, b, opts),
  ]);
  const statuses = [one.status || (one.ok ? 200 : 0), two.status || (two.ok ? 200 : 0)].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.strictEqual(store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()).length, 1);
});

test('dispute before acceptance still re-sums from the later acceptance amount', async () => {
  process.env[FLAG] = '1';
  const opts = {
    env: process.env,
    ledgerDir: process.env.AGENTS_DIR,
    reader: async (req) => {
      if (req?.head_only) return { finalized: live.finalized };
      const reversing = String(req?.tx_hash || '').toLowerCase() === TX_REV;
      return {
        found: true,
        extracted: { authorizationKey: live.auth, amount: reversing ? '500' : live.amount, payee: PAYEE },
        transfer: {
          token: USDC,
          from: reversing ? PAYEE : live.auth.authorizer,
          to: reversing ? live.auth.authorizer : PAYEE,
          amount: reversing ? '500' : live.amount,
          log_index: req.log_index,
        },
        code: '0x',
        status: 1,
        payment_block: reversing
          ? { number: 110, hash: REV_HASH, timestamp: 1_700_000_200 }
          : live.payment_block,
        finalized: live.finalized,
      };
    },
  };
  const jws = receiptJws();
  const receiptRef = engine.receiptRefFromJws(jws);
  const fields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    points_to: receiptRef,
    reason: 'output_missing',
    row_nonce: '41'.repeat(32),
  };
  const sig = await buyer.signTypedData(engine.DISPUTE_DOMAIN, engine.DISPUTE_TYPES, engine.disputeTypedMessage(fields));
  const disputed = await api.writeDispute(identity.agent_id, { ...fields, receipt_jws: jws, buyer_sig: sig }, opts);
  assert.strictEqual(disputed.ok, true, disputed.error);
  const accepted = await api.writeAcceptance(identity.agent_id, await signedAcceptance({
    receipt_jws: jws,
    row_nonce: '42'.repeat(32),
  }), opts);
  assert.strictEqual(accepted.ok, true, accepted.error);
  const resolved = await api.writeResolution(identity.agent_id, {
    points_to: disputed.row.row_digest,
    resolution: 'rejected',
    evidence_digest: '13'.repeat(32),
  }, opts);
  assert.strictEqual(resolved.ok, true, resolved.error);
  const reversed = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
  }, opts);
  assert.strictEqual(reversed.ok, true, reversed.error);
  const view = await api.readAcceptanceView(identity.agent_id, opts);
  assert.strictEqual(view.ok, true);
  assert.strictEqual(view.acceptance_summary.evaluations[0].remaining_owed, '1500');

  const collected = api.collectAcceptancePayments([
    {
      schema: engine.DISPUTE_SCHEMA,
      receipt_ref: receiptRef,
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      amount: '9999',
    },
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      amount: '2000',
    },
  ]);
  assert.strictEqual(collected[0].original_amount, '2000');
  const disputeOnly = api.collectAcceptancePayments([{
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    amount: '9999',
  }]);
  assert.strictEqual(disputeOnly[0].original_amount, '0');
});

test('flag-off acceptance routes 404 with unmatched cache headers and issuer writes need the ops token', async () => {
  const off = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPS_ADMIN_TOKEN}` },
    body: JSON.stringify({ points_to: 'aa'.repeat(32), resolution: 'rejected', evidence_digest: '13'.repeat(32) }),
  }));
  const unmatched = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/does-not-exist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }));
  assert.strictEqual(off.status, 404);
  assert.strictEqual(off.text, '{"error":"not_found"}');
  assert.strictEqual(off.headers.get('cache-control'), unmatched.headers.get('cache-control'));

  process.env[FLAG] = '1';
  installReader();
  const written = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(await signedAcceptance({ row_nonce: '51'.repeat(32) })),
  }));
  assert.strictEqual(written.status, 200, written.text);

  const holder = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      points_to: 'aa'.repeat(32),
      resolution: 'rejected',
      evidence_digest: '13'.repeat(32),
    }),
  }));
  assert.strictEqual(holder.status, 401);

  const wrong = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
    body: JSON.stringify({
      points_to: written.body.row.row_digest,
      kind: 'reversal',
      amount: '500',
      tx_hash: TX_REV,
      log_index: 1,
    }),
  }));
  assert.strictEqual(wrong.status, 403);

  const saved = process.env.OPS_ADMIN_TOKEN;
  delete process.env.OPS_ADMIN_TOKEN;
  const unset = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${saved}` },
    body: JSON.stringify({
      points_to: 'aa'.repeat(32),
      resolution: 'rejected',
      evidence_digest: '13'.repeat(32),
    }),
  }));
  process.env.OPS_ADMIN_TOKEN = saved;
  assert.strictEqual(unset.status, 401);

  const malformedTx = `0x${'56'.repeat(32)}`;
  const malformedBody = await signedAcceptance({
    row_nonce: '52'.repeat(32),
    receipt_jws: receiptJws(`base:${malformedTx}`),
  });
  malformedBody.payment_ref = { chain_id: 8453, tx_hash: malformedTx, log_index: 3 };
  const malformed = await json(await fetch(`${base}/v1/agents/${otherIdentity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...malformedBody,
      session: otherIdentity.session,
      buyer_sig: '0x1234',
    }),
  }));
  assert.strictEqual(malformed.status, 400);
  assert.strictEqual(malformed.body.error, 'signer_scheme_unsupported');
  assert.strictEqual(api.acceptanceFailureStatus({ ok: false, error: 'signer_scheme_unsupported' }), 400);
  assert.strictEqual(api.acceptanceFailureStatus({ ok: false, status: 409, error: 'row_nonce_conflict' }), 409);
});

test('round 2 guards reject zero reversals, bind parties, and fail closed with assertions', async () => {
  process.env[FLAG] = '1';
  const authorizer = buyer.address.toLowerCase();

  assert.doesNotThrow(() => {
    assert.deepEqual(store.readBuyerAcceptanceRows('../bad', storeOpts()), []);
  });
  assert.doesNotThrow(() => {
    const rejected = store.appendBuyerAcceptanceRow('../bad', { schema: engine.ACCEPTANCE_SCHEMA }, storeOpts());
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'invalid_agent_id');
  });

  assert.doesNotThrow(() => {
    assert.strictEqual(chain.authorizationFromReceipt({
      logs: [authLog(authorizer, AUTH_NONCE, '0x2')],
    }, { log_index: 3 }), null);
  });
  assert.doesNotThrow(() => {
    assert.strictEqual(chain.authorizationFromReceipt({
      logs: [
        authLog(authorizer, AUTH_NONCE, '0x2'),
        transferLog(authorizer, PAYEE, '0x0', '0x3'),
      ],
    }, { log_index: 3 }), null);
  });

  const zeroInput = engine.validateReversalInput({
    points_to: 'aa'.repeat(32),
    kind: 'reversal',
    amount: '0',
    tx_hash: TX_REV,
    log_index: 1,
  });
  assert.strictEqual(zeroInput.ok, false);
  assert.strictEqual(zeroInput.status, 400);
  assert.strictEqual(zeroInput.error, 'invalid_amount');

  const foreignPayment = await chain.readFinalizedPayment({ tx_hash: TX, log_index: 3 }, {
    reader: async () => ({
      found: true,
      status: 1,
      extracted: {
        authorizationKey: {
          chainId: 8453,
          token: `0x${'11'.repeat(20)}`,
          authorizer,
          nonce: AUTH_NONCE,
        },
        amount: '2000',
      },
      code: '0x',
      payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 },
    }),
  });
  assert.strictEqual(foreignPayment.ok, false);
  assert.strictEqual(foreignPayment.error, 'token_not_usdc');

  const revertedRefund = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({
      found: true,
      status: '0x0',
      transfer: { token: USDC, from: PAYEE, to: authorizer, amount: '500', log_index: 1 },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(revertedRefund.ok, false);
  assert.strictEqual(revertedRefund.error, 'payment_reverted');

  const wrongIndex = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({
      found: true,
      status: 1,
      transfer: { token: USDC, from: PAYEE, to: authorizer, amount: '500', log_index: 9 },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(wrongIndex.ok, false);
  assert.strictEqual(wrongIndex.error, 'authorization_unreadable');

  const zeroSettlement = await chain.readFinalizedSettlement({ tx_hash: TX_REV, log_index: 1 }, {
    reader: async () => ({
      found: true,
      status: 1,
      transfer: { token: USDC, from: PAYEE, to: authorizer, amount: '0', log_index: 1 },
      payment_block: { number: 110, hash: REV_HASH, timestamp: 3 },
      finalized: { number: 120, hash: FINAL_HASH, timestamp: 4 },
    }),
  });
  assert.strictEqual(zeroSettlement.ok, false);

  const once = engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '40', block_number: 110, log_index: 1, tx_hash: TX_REV, row_digest: 'a1'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '40', block_number: 111, log_index: 1, tx_hash: TX_REV, row_digest: 'a2'.repeat(32) },
  ], '2000');
  assert.strictEqual(once.verified_sum, '40');

  const zeroState = engine.evaluateAcceptanceState([
    {
      schema: engine.ACCEPTANCE_SCHEMA,
      receipt_ref: 'aa'.repeat(32),
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      amount: '2000',
      row_digest: 'b1'.repeat(32),
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      receipt_ref: 'aa'.repeat(32),
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      points_to: 'b1'.repeat(32),
      amount: '0',
      block_number: 110,
      log_index: 1,
      tx_hash: TX_REV,
      row_digest: 'b2'.repeat(32),
    },
  ], {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    original_amount: '2000',
  });
  assert.strictEqual(zeroState.state, 'accepted');
  assert.strictEqual(zeroState.reversed, false);
  assert.strictEqual(zeroState.verified_reversal_sum, '0');

  const party = { to: authorizer, from: PAYEE, block: 110 };
  const opts = {
    env: process.env,
    ledgerDir: process.env.AGENTS_DIR,
    reader: async (req) => {
      if (req?.head_only) return { finalized: live.finalized };
      const tx = String(req?.tx_hash || '').toLowerCase();
      const reversing = tx === TX_REV || tx === `0x${'78'.repeat(32)}`;
      const earlier = tx === `0x${'78'.repeat(32)}`;
      return {
        found: true,
        extracted: {
          authorizationKey: live.auth,
          amount: reversing ? '500' : live.amount,
          payee: PAYEE,
        },
        transfer: {
          token: USDC,
          from: reversing ? party.from : live.auth.authorizer,
          to: reversing ? party.to : PAYEE,
          amount: reversing ? '500' : live.amount,
          log_index: req.log_index,
        },
        code: '0x',
        status: 1,
        payment_block: earlier
          ? { number: 90, hash: `0x${'79'.repeat(32)}`, timestamp: 1_699_999_000 }
          : reversing
            ? { number: party.block, hash: REV_HASH, timestamp: 1_700_000_200 }
            : live.payment_block,
        finalized: live.finalized,
      };
    },
  };

  const accepted = await api.writeAcceptance(identity.agent_id, await signedAcceptance({ row_nonce: '61'.repeat(32) }), opts);
  assert.strictEqual(accepted.ok, true, accepted.error);

  const otherTx = `0x${'34'.repeat(32)}`;
  const stolenBody = await signedAcceptance({
    row_nonce: '62'.repeat(32),
    receipt_jws: receiptJws(`base:${TX}`),
  });
  const stolen = await api.writeAcceptance(otherIdentity.agent_id, { ...stolenBody, session: otherIdentity.session }, opts);
  assert.strictEqual(stolen.status, 409);
  assert.strictEqual(stolen.error, 'acceptance_immutable');

  const foreignJws = receiptJws(`base:${otherTx}`);
  const foreignRef = engine.receiptRefFromJws(foreignJws);
  const receiptMismatchFields = {
    receipt_ref: foreignRef,
    payment_ref: accepted.row.payment_ref,
    points_to: accepted.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '63'.repeat(32),
  };
  const receiptMismatch = await api.writeDispute(identity.agent_id, {
    ...receiptMismatchFields,
    receipt_jws: foreignJws,
    buyer_sig: await buyer.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage(receiptMismatchFields),
    ),
  }, opts);
  assert.strictEqual(receiptMismatch.ok, false);
  assert.strictEqual(receiptMismatch.error, 'payment_ref_mismatch');

  const refMismatchFields = {
    receipt_ref: 'ee'.repeat(32),
    payment_ref: accepted.row.payment_ref,
    points_to: accepted.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '64'.repeat(32),
  };
  const refMismatch = await api.writeDispute(identity.agent_id, {
    ...refMismatchFields,
    buyer_sig: await buyer.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage(refMismatchFields),
    ),
  }, opts);
  assert.strictEqual(refMismatch.ok, false);
  assert.strictEqual(refMismatch.error, 'receipt_ref_mismatch');

  const savedAuth = live.auth;
  live.auth = { ...live.auth, authorizer: other.address.toLowerCase() };
  const authorizerFields = {
    receipt_ref: accepted.row.receipt_ref,
    payment_ref: accepted.row.payment_ref,
    points_to: accepted.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '65'.repeat(32),
  };
  const authorizerMismatch = await api.writeDispute(identity.agent_id, {
    ...authorizerFields,
    buyer_sig: await buyer.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage(authorizerFields),
    ),
  }, opts);
  live.auth = savedAuth;
  assert.strictEqual(authorizerMismatch.ok, false);
  assert.ok(authorizerMismatch.status === 400 || authorizerMismatch.status === 409);
  assert.strictEqual(authorizerMismatch.error, 'signer_mismatch');

  party.to = other.address.toLowerCase();
  const wrongTo = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
  }, opts);
  assert.strictEqual(wrongTo.ok, false);
  assert.strictEqual(wrongTo.error, 'reversal_not_bound');

  party.to = authorizer;
  party.from = other.address.toLowerCase();
  const wrongFrom = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
  }, opts);
  assert.strictEqual(wrongFrom.ok, false);
  assert.strictEqual(wrongFrom.error, 'reversal_not_bound');

  party.from = PAYEE;
  const earlier = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'reversal',
    amount: '500',
    tx_hash: `0x${'78'.repeat(32)}`,
    log_index: 1,
  }, opts);
  assert.strictEqual(earlier.status, 400);
  assert.strictEqual(earlier.error, 'reversal_before_payment');

  const firstRev = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
    row_nonce: '66'.repeat(32),
  }, opts);
  assert.strictEqual(firstRev.ok, true, firstRev.error);
  const replay = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
    row_nonce: '66'.repeat(32),
  }, opts);
  assert.strictEqual(replay.ok, true, replay.error);
  assert.strictEqual(replay.idempotent, true);
  const dup = await api.writeReversal(identity.agent_id, {
    points_to: accepted.row.row_digest,
    kind: 'shortfall',
    amount: '500',
    tx_hash: TX_REV,
    log_index: 1,
    row_nonce: '67'.repeat(32),
  }, opts);
  assert.strictEqual(dup.status, 409);
  assert.strictEqual(dup.error, 'settlement_already_recorded');

  delete process.env[FLAG];
  const routes = [
    ['POST', `/v1/agents/${identity.agent_id}/book/acceptance`],
    ['POST', `/v1/agents/${identity.agent_id}/book/acceptance/dispute`],
    ['POST', `/v1/agents/${identity.agent_id}/book/acceptance/resolution`],
    ['POST', `/v1/agents/${identity.agent_id}/book/acceptance/reversal`],
    ['GET', `/v1/agents/${identity.agent_id}/book/acceptance`],
  ];
  for (const [method, route] of routes) {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-xfuel-session': identity.session },
      body: method === 'POST' ? JSON.stringify({ session: identity.session }) : undefined,
    });
    assert.strictEqual(res.status, 404);
    assert.strictEqual(await res.text(), '{"error":"not_found"}');
    assert.strictEqual(res.headers.get('cache-control'), 'private, no-store');
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.equal(res.headers.get('etag') != null, true);
    assert.equal(res.headers.get('vary'), null);
  }
});

test('cross-agent acceptance conflict waits for a valid buyer signature, and one agent lock does not stall another agent', async () => {
  process.env[FLAG] = '1';
  const snapshot = (req) => ({
    found: true,
    extracted: { authorizationKey: live.auth, amount: live.amount, payee: PAYEE },
    transfer: {
      token: USDC,
      from: live.auth.authorizer,
      to: PAYEE,
      amount: live.amount,
      log_index: req.log_index,
    },
    code: '0x',
    status: 1,
    payment_block: live.payment_block,
    finalized: live.finalized,
  });
  const opts = {
    env: process.env,
    ledgerDir: process.env.AGENTS_DIR,
    reader: async (req) => {
      if (req?.head_only) return { finalized: live.finalized };
      return snapshot(req);
    },
  };

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const hangTx = `0x${'81'.repeat(32)}`;
  const hangJws = receiptJws(`base:${hangTx}`);
  const hangRef = engine.receiptRefFromJws(hangJws);
  const hangFields = {
    receipt_ref: hangRef,
    payment_ref: { chain_id: 8453, tx_hash: hangTx, log_index: 3 },
    points_to: hangRef,
    reason: 'output_missing',
    row_nonce: '75'.repeat(32),
  };
  const hangDispute = api.writeDispute(identity.agent_id, {
    ...hangFields,
    receipt_jws: hangJws,
    buyer_sig: await buyer.signTypedData(
      engine.DISPUTE_DOMAIN,
      engine.DISPUTE_TYPES,
      engine.disputeTypedMessage(hangFields),
    ),
  }, {
    ...opts,
    reader: async (req) => {
      if (req?.head_only) return { finalized: live.finalized };
      entered();
      await gate;
      return snapshot(req);
    },
  });

  let queued = Promise.resolve(null);
  let otherWrite = Promise.resolve(null);
  try {
    await started;
    const queuedBody = await signedAcceptance({
      row_nonce: '76'.repeat(32),
      receipt_jws: hangJws,
    });
    queuedBody.payment_ref = { chain_id: 8453, tx_hash: hangTx, log_index: 3 };
    queuedBody.buyer_sig = await buyer.signTypedData(
      engine.ACCEPTANCE_DOMAIN,
      engine.ACCEPTANCE_TYPES,
      engine.acceptanceTypedMessage({
        receipt_ref: queuedBody.receipt_ref,
        payment_ref: queuedBody.payment_ref,
        received_digest: queuedBody.received_digest,
        window_s: null,
        signed_at: queuedBody.signed_at,
        row_nonce: queuedBody.row_nonce,
      }),
    );
    queued = api.writeAcceptance(identity.agent_id, queuedBody, opts);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();

    const otherTx = `0x${'82'.repeat(32)}`;
    const otherBody = await signedAcceptance({
      row_nonce: '77'.repeat(32),
      receipt_jws: receiptJws(`base:${otherTx}`),
    });
    otherBody.session = otherIdentity.session;
    otherBody.payment_ref = { chain_id: 8453, tx_hash: otherTx, log_index: 3 };
    otherBody.buyer_sig = await buyer.signTypedData(
      engine.ACCEPTANCE_DOMAIN,
      engine.ACCEPTANCE_TYPES,
      engine.acceptanceTypedMessage({
        receipt_ref: otherBody.receipt_ref,
        payment_ref: otherBody.payment_ref,
        received_digest: otherBody.received_digest,
        window_s: null,
        signed_at: otherBody.signed_at,
        row_nonce: otherBody.row_nonce,
      }),
    );
    otherWrite = api.writeAcceptance(otherIdentity.agent_id, otherBody, opts);
    let timer;
    const finished = await Promise.race([
      otherWrite.then((result) => ({ timedOut: false, result })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), 2000);
      }),
    ]);
    clearTimeout(timer);
    assert.strictEqual(finished.timedOut, false);
    assert.strictEqual(finished.result.ok, true, finished.result.error);
  } finally {
    release();
    await Promise.allSettled([hangDispute, queued, otherWrite]);
  }

  const first = await api.writeAcceptance(identity.agent_id, await signedAcceptance({ row_nonce: '71'.repeat(32) }), opts);
  assert.strictEqual(first.ok, true, first.error);

  const forged = await signedAcceptance({ row_nonce: '72'.repeat(32), wallet: other });
  forged.session = otherIdentity.session;
  forged.signer = other.address;
  const leaked = await api.writeAcceptance(otherIdentity.agent_id, forged, opts);
  assert.strictEqual(leaked.ok, false);
  assert.strictEqual(leaked.status, 400);
  assert.strictEqual(leaked.error, 'signer_mismatch');

  const badSig = await signedAcceptance({ row_nonce: '73'.repeat(32) });
  badSig.session = otherIdentity.session;
  badSig.buyer_sig = '0x1234';
  const malformed = await api.writeAcceptance(otherIdentity.agent_id, badSig, opts);
  assert.strictEqual(malformed.ok, false);
  assert.strictEqual(malformed.status, 400);
  assert.strictEqual(malformed.error, 'signer_scheme_unsupported');

  const honest = await signedAcceptance({ row_nonce: '74'.repeat(32) });
  honest.session = otherIdentity.session;
  const conflict = await api.writeAcceptance(otherIdentity.agent_id, honest, opts);
  assert.strictEqual(conflict.ok, false);
  assert.strictEqual(conflict.status, 409);
  assert.strictEqual(conflict.error, 'acceptance_immutable');
});
