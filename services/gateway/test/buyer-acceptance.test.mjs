/**
 * Buyer acceptance Phase 1: flag, journal, finality, signatures, disputes,
 * reversals, possession, and privacy. Flag default OFF. Side store only.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'buyer-acceptance-'));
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
process.env.RECEIPT_SIGNING_SECRET = 'test-buyer-acceptance-secret';
delete process.env.CHIT_BUYER_ACCEPTANCE_ENABLED;
process.env.OPS_ADMIN_TOKEN = 'test-buyer-acceptance-ops';
delete process.env.CHIT_VOUCHER_CHANNEL_EVIDENCE_ENABLED;
delete process.env.CHIT_UNSETTLED_CLOSURE_ENABLED;

const { createApp } = await import('../src/server.js');
const flags = await import('../src/x402-flags.js');
const engine = await import('../src/buyer-acceptance.js');
const store = await import('../src/buyer-acceptance-store.js');
const chain = await import('../src/buyer-acceptance-chain.js');
const { signJws, initIssuerKey } = await import('../src/issuer-key.js');
const { publicHealthBody } = await import('../src/public-metrics.js');

const FLAG = 'CHIT_BUYER_ACCEPTANCE_ENABLED';
const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const TX_REV2 = `0x${'ef'.repeat(32)}`;
const NONCE = `0x${'11'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const REV_HASH = `0x${'66'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const BUYER_KEY = `0x${'77'.repeat(32)}`;
const OTHER_KEY = `0x${'88'.repeat(32)}`;

const buyer = new ethers.Wallet(BUYER_KEY);
const other = new ethers.Wallet(OTHER_KEY);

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

function enableFlag(value = '1') {
  process.env[FLAG] = value;
}

function disableFlag() {
  delete process.env[FLAG];
}

function liveState(overrides = {}) {
  return {
    amount: '2000',
    code: '0x',
    auth: {
      chainId: 8453,
      token: USDC,
      authorizer: buyer.address.toLowerCase(),
      nonce: AUTH_NONCE,
    },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
    reversal: {
      amount: '500',
      payment_block: { number: 110, hash: REV_HASH, timestamp: 1_700_000_200 },
    },
    reversal2: {
      amount: '250',
      payment_block: { number: 111, hash: `0x${'99'.repeat(32)}`, timestamp: 1_700_000_220 },
    },
    failRpc: false,
    unfinalized: false,
    ...overrides,
  };
}

function installReader() {
  const reader = async (req) => {
    if (live.failRpc) return { rpc_error: true };
    if (req?.head_only) return { finalized: live.finalized };
    const tx = String(req?.tx_hash || '').toLowerCase();
    let amount = live.amount;
    let payment_block = live.payment_block;
    if (tx === TX_REV) {
      amount = live.reversal.amount;
      payment_block = live.reversal.payment_block;
    } else if (tx === TX_REV2) {
      amount = live.reversal2.amount;
      payment_block = live.reversal2.payment_block;
    }
    if (live.unfinalized) {
      payment_block = { ...payment_block, number: live.finalized.number + 5 };
    }
    const reversing = tx === TX_REV || tx === TX_REV2;
    return {
      found: true,
      extracted: {
        authorizationKey: live.auth,
        amount,
        log_index: req.log_index,
        payer: live.auth.authorizer,
        payee: PAYEE,
      },
      transfer: {
        token: live.auth.token,
        from: reversing ? PAYEE : live.auth.authorizer,
        to: reversing ? live.auth.authorizer : PAYEE,
        amount,
        log_index: req.log_index,
      },
      code: live.code,
      status: 1,
      receipt: { status: '0x1', blockHash: payment_block.hash },
      payment_block,
      finalized: live.finalized,
    };
  };
  chain.setBuyerAcceptanceChainReaderForTests(reader);
  if (app) app.locals.buyerAcceptanceChainReader = reader;
}

function receiptJws(extra = {}) {
  initIssuerKey();
  const claims = {
    task_id: 'task-accept-1',
    payment: { ref: extra.paymentRef || `base:${TX}`, rail: 'usdc', amount: '2000' },
    route: { hub: 'akash', model: 'xfuel/auto' },
    ...extra,
  };
  return signJws(claims, { typ: 'chit402-receipt+jwt' }).jws;
}

async function signedAcceptance(overrides = {}) {
  const jws = overrides.receipt_jws || receiptJws(overrides.receiptClaims || {});
  const receiptRef = overrides.receipt_ref || engine.receiptRefFromJws(jws);
  const fields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    received_digest: RECEIVED,
    outcome: 'accept',
    signed_at: 1_700_000_100,
    row_nonce: overrides.row_nonce || NONCE,
    window_s: overrides.window_s,
    ...overrides.fields,
  };
  const typed = engine.acceptanceTypedMessage({
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    received_digest: fields.received_digest,
    window_s: fields.window_s == null ? null : fields.window_s,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
  });
  const wallet = overrides.wallet || buyer;
  const buyer_sig = await wallet.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return {
    session: (overrides.agent || identity).session,
    receipt_jws: jws,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    received_digest: fields.received_digest,
    outcome: fields.outcome,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    buyer_sig,
    signer: wallet.address,
    ...(fields.window_s != null ? { window_s: fields.window_s } : {}),
    ...overrides.body,
  };
}

async function postAcceptance(agent, body) {
  return json(await fetch(`${base}/v1/agents/${agent.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

function issuerHeaders() {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${process.env.OPS_ADMIN_TOKEN}`,
  };
}

before(async () => {
  initIssuerKey();
  app = await createApp();
  identity = app.locals.__test.agentRegistry.allocate({ taskId: 'buyer-accept-book' });
  otherIdentity = app.locals.__test.agentRegistry.allocate({ taskId: 'buyer-accept-other' });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  chain.clearBuyerAcceptanceChainReaderForTests();
  disableFlag();
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  disableFlag();
  live = liveState();
  installReader();
  store.resetBuyerAcceptanceStoreOpenCount();
  const dir = path.join(process.env.AGENTS_DIR, 'buyer-acceptance');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('flag accepts only exact 1, stays off /health, and flag-off routes 404 with no files opened', async () => {
  assert.equal(flags.buyerAcceptanceEnabled({}), false);
  assert.equal(flags.buyerAcceptanceEnabled({ [FLAG]: 'true' }), false);
  assert.equal(flags.buyerAcceptanceEnabled({ [FLAG]: 'yes' }), false);
  assert.equal(flags.buyerAcceptanceEnabled({ [FLAG]: '2' }), false);
  assert.equal(flags.buyerAcceptanceEnabled({ [FLAG]: 'TRUE' }), false);
  assert.equal(flags.buyerAcceptanceEnabled({ [FLAG]: '1' }), true);
  assert.equal(engine.buyerAcceptanceEnabled({ [FLAG]: '1' }), true);

  const health = JSON.stringify(publicHealthBody({}));
  assert.equal(health.includes('BUYER_ACCEPTANCE'), false);
  assert.equal(health.includes('buyer_acceptance'), false);
  const healthHttp = await json(await fetch(`${base}/health`));
  assert.equal(healthHttp.status, 200);
  assert.equal(healthHttp.text.includes('buyer_acceptance'), false);
  assert.equal(healthHttp.text.includes('BUYER_ACCEPTANCE'), false);

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 200);
  assert.equal('acceptance_summary' in book.body, false);
  assert.equal('acceptance_rows' in book.body, false);

  const missing = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(missing.status, 404);
  assert.equal(missing.text, '{"error":"not_found"}');
  const unmatched = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/does-not-exist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(unmatched.status, 404);
  assert.equal(unmatched.text, missing.text);
  assert.equal(missing.headers.get('cache-control'), unmatched.headers.get('cache-control'));

  for (const suffix of ['/dispute', '/resolution', '/reversal']) {
    const res = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance${suffix}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: identity.session }),
    }));
    assert.equal(res.status, 404);
    assert.equal(res.text, '{"error":"not_found"}');
  }
  const getOff = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(getOff.status, 404);

  process.env[FLAG] = 'true';
  const stillOff = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(stillOff.status, 404);

  assert.equal(store.buyerAcceptanceFileExists(identity.agent_id, storeOpts()), false);
  assert.equal(store.buyerAcceptanceDirExists(storeOpts()), false);
  assert.equal(store.buyerAcceptanceStoreOpenCount(), 0);
  assert.deepEqual(store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()), []);
  assert.equal(store.buyerAcceptanceStoreOpenCount(), 0);
});

test('pure evaluator never times out without an offer window and never writes a timeout row', () => {
  const rows = [];
  const noWindow = engine.evaluateAcceptanceState(rows, {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    offer_window_s: null,
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1000 + 10_000_000 },
  });
  assert.equal(noWindow.state, 'unaccepted');
  assert.equal(noWindow.timed_out_released, false);
  assert.equal(noWindow.label, 'unaccepted');

  const timed = engine.evaluateAcceptanceState(rows, {
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    offer_window_s: 60,
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1060 },
  });
  assert.equal(timed.state, 'timed_out_released');
  assert.equal(timed.label, 'no buyer statement in the book by T; released by timeout');
  assert.equal(timed.timeout_at, 1060);
  assert.deepEqual(timed.payment, { tx_hash: TX, log_index: 3 });
  assert.deepEqual(timed.finality_block, { number: 200, hash: FINAL_HASH });

  const beforeT = engine.evaluateAcceptanceState(rows, {
    offer_window_s: 60,
    payment_block: { timestamp: 1000 },
    finalized_block: { number: 200, hash: FINAL_HASH, timestamp: 1059 },
  });
  assert.equal(beforeT.state, 'unaccepted');
  assert.equal(beforeT.timed_out_released, false);
});

test('continues_from re-sum sorted by block_number and log_index overrides disagreeing remaining_owed', () => {
  const rows = [
    {
      schema: engine.REVERSAL_SCHEMA,
      amount: '100',
      remaining_owed: '9999',
      block_number: 12,
      log_index: 2,
      row_digest: 'bb'.repeat(32),
    },
    {
      schema: engine.REVERSAL_SCHEMA,
      amount: '50',
      remaining_owed: '1',
      block_number: 11,
      log_index: 9,
      row_digest: 'aa'.repeat(32),
    },
  ];
  const resum = engine.resumsReversalChain(rows, '2000');
  assert.equal(resum.verified_sum, '150');
  assert.equal(resum.remaining_owed, '1850');
  assert.equal(resum.remaining_owed_mismatch, true);
  assert.equal(resum.ordered[0].block_number, 11);
  assert.equal(resum.ordered[1].block_number, 12);
  assert.equal(resum.remaining_owed_flags[0].resum_remaining_owed, '1950');
});

test('acceptance write binds live finalized payment, ignores caller chain, and stays off the book ledger', async () => {
  enableFlag('1');
  const jws = receiptJws({ offer_window_s: 90 });
  const body = await signedAcceptance({ receipt_jws: jws, window_s: 30 });
  body.chain = { finalized: { number: 1, hash: BLOCK_HASH }, payer: other.address };
  body.authorizationKey = {
    chainId: 8453,
    token: USDC,
    authorizer: other.address,
    nonce: AUTH_NONCE,
  };
  const cleaned = engine.validateAcceptanceInput(body);
  assert.equal(cleaned.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned.value, 'chain'), false);
  const written = await postAcceptance(identity, body);
  assert.equal(written.status, 200, written.text);
  assert.equal(written.body.ok, true);
  assert.equal(written.body.row.schema, 'chit402.buyer_acceptance.v1');
  assert.equal(written.body.row.outcome, 'accept');
  assert.equal(written.body.row.authorizationKey.authorizer, buyer.address.toLowerCase());
  assert.equal(written.body.row.authorizationKey.nonce, AUTH_NONCE);
  assert.equal(written.body.row.finalized_block.number, 120);
  assert.equal(written.body.row.finalized_block.hash, FINAL_HASH);
  assert.equal(written.body.row.window_s, 90);
  assert.equal(written.body.row.window_mismatch, true);
  assert.equal(written.body.row.buyer_window_s, 30);
  assert.equal(typeof written.body.row.issuer_jws, 'string');
  assert.equal(written.body.row.receipt_ref, engine.receiptRefFromJws(jws));

  const rows = store.readBuyerAcceptanceRows(identity.agent_id, storeOpts());
  assert.equal(rows.length, 1);
  const ledger = path.join(process.env.AGENTS_DIR, 'usage-settled.jsonl');
  if (fs.existsSync(ledger)) {
    const text = fs.readFileSync(ledger, 'utf8');
    assert.equal(text.includes('chit402.buyer_acceptance.v1'), false);
  }
  const side = path.join(process.env.AGENTS_DIR, 'buyer-acceptance', `${identity.agent_id}.jsonl`);
  assert.equal(fs.existsSync(side), true);

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 200);
  assert.ok(book.body.acceptance_summary);
  assert.ok(Array.isArray(book.body.acceptance_rows));
  assert.equal(book.body.acceptance_rows.length, 1);
  assert.equal(book.body.acceptance_rows[0].payer, undefined);
  assert.equal(book.body.acceptance_rows[0].session, undefined);

  const view = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(view.status, 200);
  assert.equal(view.body.acceptance_summary.evaluations[0].state, 'accepted');
  assert.equal(view.body.acceptance_summary.evaluations[0].label, 'accepted');
});

test('unfinalized payment, RPC failure, wrong signer, zero digest, and non-accept outcome are rejected', async () => {
  enableFlag('1');
  live.unfinalized = true;
  const unfinalized = await postAcceptance(identity, await signedAcceptance());
  assert.equal(unfinalized.status, 400);
  assert.equal(unfinalized.body.error, 'payment_not_finalized');

  live = liveState({ failRpc: true });
  installReader();
  const rpc = await postAcceptance(identity, await signedAcceptance({ row_nonce: 'aa'.repeat(32) }));
  assert.equal(rpc.status, 502);
  assert.equal(rpc.body.error, 'COULD_NOT_CHECK');

  const sneaky = async (req) => {
    if (req?.head_only) return { finalized: live.finalized };
    return {
      rpc_error: true,
      found: true,
      extracted: {
        authorizationKey: live.auth,
        amount: live.amount,
        log_index: req.log_index,
        payer: live.auth.authorizer,
      },
      code: live.code,
      status: 1,
      receipt: { status: '0x1', blockHash: live.payment_block.hash },
      payment_block: live.payment_block,
      finalized: live.finalized,
    };
  };
  chain.setBuyerAcceptanceChainReaderForTests(sneaky);
  app.locals.buyerAcceptanceChainReader = sneaky;
  const rpcShaped = await postAcceptance(identity, await signedAcceptance({ row_nonce: 'a1'.repeat(32) }));
  assert.equal(rpcShaped.status, 502);
  assert.equal(rpcShaped.body.error, 'COULD_NOT_CHECK');

  live = liveState();
  installReader();
  const wrong = await postAcceptance(identity, await signedAcceptance({
    wallet: other,
    row_nonce: 'bb'.repeat(32),
  }));
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, 'signer_mismatch');

  const zero = await postAcceptance(identity, await signedAcceptance({
    row_nonce: 'cc'.repeat(32),
    fields: { received_digest: '00'.repeat(32) },
  }));
  assert.equal(zero.status, 400);
  assert.equal(zero.body.error, 'received_digest_required');

  const outcome = await postAcceptance(identity, await signedAcceptance({
    row_nonce: 'dd'.repeat(32),
    fields: { outcome: 'reject' },
  }));
  assert.equal(outcome.status, 400);
  assert.equal(outcome.body.error, 'outcome_not_accept');

  live = liveState({ code: '0x60016000' });
  installReader();
  const contract = await postAcceptance(identity, await signedAcceptance({ row_nonce: 'ee'.repeat(32) }));
  assert.equal(contract.status, 400);
  assert.equal(contract.body.error, 'signer_scheme_unsupported');

  live = liveState({
    payment_block: { number: 120, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
  });
  installReader();
  const atFinalized = await postAcceptance(identity, await signedAcceptance({ row_nonce: 'e1'.repeat(32) }));
  assert.equal(atFinalized.status, 200, atFinalized.text);
  assert.equal(atFinalized.body.row.finalized_block.number, 120);
});

test('duplicate row_nonce with conflicting fields returns 409 and identical replay is idempotent', async () => {
  enableFlag('1');
  const firstBody = await signedAcceptance();
  const first = await postAcceptance(identity, firstBody);
  assert.equal(first.status, 200, first.text);
  const replay = await postAcceptance(identity, firstBody);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.idempotent, true);
  live.finalized = { number: 140, hash: `0x${'77'.repeat(32)}`, timestamp: 1_700_000_800 };
  const advanced = await postAcceptance(identity, firstBody);
  assert.equal(advanced.status, 200, advanced.text);
  assert.equal(advanced.body.idempotent, true);
  live = liveState();
  installReader();

  const conflict = await postAcceptance(identity, await signedAcceptance({
    fields: { received_digest: '44'.repeat(32) },
  }));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'row_nonce_conflict');
  assert.equal(store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()).length, 1);
});

test('dispute freezes release, resolution and reversal bind points_to, cross-agent targets 409', async () => {
  enableFlag('1');
  const accepted = await postAcceptance(identity, await signedAcceptance());
  assert.equal(accepted.status, 200, accepted.text);
  const acceptanceDigest = accepted.body.row.row_digest;

  const disputeNonce = '12'.repeat(32);
  const disputeFields = {
    receipt_ref: accepted.body.row.receipt_ref,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    points_to: acceptanceDigest,
    reason: 'wrong_model',
    row_nonce: disputeNonce,
  };
  const disputeSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(disputeFields),
  );
  const disputed = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/dispute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      ...disputeFields,
      buyer_sig: disputeSig,
      signer: buyer.address,
      chain: { ignore: true },
    }),
  }));
  assert.equal(disputed.status, 200, disputed.text);
  assert.equal(disputed.body.row.schema, 'chit402.buyer_dispute.v1');

  const frozen = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(frozen.status, 200);
  assert.equal(frozen.body.acceptance_summary.evaluations[0].state, 'disputed');
  assert.equal(frozen.body.acceptance_summary.evaluations[0].release_stopped, true);
  assert.equal(frozen.body.acceptance_summary.evaluations[0].timed_out_released, false);

  const unknown = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: 'ff'.repeat(32),
      resolution: 'rejected',
      evidence_digest: '13'.repeat(32),
    }),
  }));
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.error, 'points_to_unknown');

  const otherTx = `0x${'34'.repeat(32)}`;
  const otherAccept = await postAcceptance(otherIdentity, await signedAcceptance({
    agent: otherIdentity,
    row_nonce: '14'.repeat(32),
    receipt_jws: receiptJws({ paymentRef: `base:${otherTx}` }),
    fields: { payment_ref: { chain_id: 8453, tx_hash: otherTx, log_index: 3 } },
  }));
  assert.equal(otherAccept.status, 200, otherAccept.text);
  const replayOther = await postAcceptance(otherIdentity, await signedAcceptance({
    agent: otherIdentity,
    row_nonce: '14'.repeat(32),
    receipt_jws: receiptJws({ paymentRef: `base:${TX}` }),
  }));
  assert.equal(replayOther.status, 409);
  assert.equal(replayOther.body.error, 'acceptance_immutable');
  const otherDisputeNonce = '1a'.repeat(32);
  const otherDisputeFields = {
    receipt_ref: otherAccept.body.row.receipt_ref,
    payment_ref: { chain_id: 8453, tx_hash: otherTx, log_index: 3 },
    points_to: otherAccept.body.row.row_digest,
    reason: 'wrong_model',
    row_nonce: otherDisputeNonce,
  };
  const otherDisputeSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(otherDisputeFields),
  );
  const otherDisputed = await json(await fetch(`${base}/v1/agents/${otherIdentity.agent_id}/book/acceptance/dispute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: otherIdentity.session,
      ...otherDisputeFields,
      buyer_sig: otherDisputeSig,
      signer: buyer.address,
    }),
  }));
  assert.equal(otherDisputed.status, 200, otherDisputed.text);
  const cross = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: otherDisputed.body.row.row_digest,
      resolution: 'rejected',
      evidence_digest: '13'.repeat(32),
    }),
  }));
  assert.equal(cross.status, 409);
  assert.equal(cross.body.error, 'points_to_cross_agent');

  const resolved = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: disputed.body.row.row_digest,
      resolution: 'rejected',
      evidence_digest: '13'.repeat(32),
    }),
  }));
  assert.equal(resolved.status, 200, resolved.text);
  assert.equal(resolved.body.row.schema, 'chit402.buyer_dispute_resolution.v1');
  assert.equal(typeof resolved.body.row.issuer_jws, 'string');

  const after = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(after.body.acceptance_summary.evaluations[0].state, 'accepted');

  const badAmount = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: acceptanceDigest,
      kind: 'shortfall',
      amount: '-1',
      tx_hash: TX_REV,
      log_index: 1,
    }),
  }));
  assert.equal(badAmount.status, 400);
  assert.equal(badAmount.body.error, 'invalid_amount');

  const savedRev2 = live.reversal2.payment_block;
  live.reversal2.payment_block = { number: 90, hash: `0x${'99'.repeat(32)}`, timestamp: 1_699_999_000 };
  const earlier = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: acceptanceDigest,
      kind: 'reversal',
      amount: '250',
      tx_hash: TX_REV2,
      log_index: 0,
    }),
  }));
  live.reversal2.payment_block = savedRev2;
  assert.equal(earlier.status, 400);
  assert.equal(earlier.body.error, 'reversal_before_payment');

  const reversed = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: acceptanceDigest,
      kind: 'shortfall',
      amount: '500',
      remaining_owed: '1',
      tx_hash: TX_REV,
      log_index: 1,
    }),
  }));
  assert.equal(reversed.status, 200, reversed.text);
  assert.equal(reversed.body.row.kind, 'shortfall');
  assert.equal(reversed.body.row.amount, '500');
  assert.equal(reversed.body.row.block_number, 110);

  const chained = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: acceptanceDigest,
      continues_from: reversed.body.row.row_digest,
      kind: 'reversal',
      amount: '250',
      remaining_owed: '9999',
      tx_hash: TX_REV2,
      log_index: 0,
    }),
  }));
  assert.equal(chained.status, 200, chained.text);

  const unknownContinue = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: acceptanceDigest,
      continues_from: 'ab'.repeat(32),
      kind: 'reversal',
      amount: '250',
      tx_hash: TX_REV2,
      log_index: 0,
    }),
  }));
  assert.equal(unknownContinue.status, 409);

  const view = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(view.body.acceptance_summary.evaluations[0].state, 'reversed');
  assert.equal(view.body.acceptance_summary.evaluations[0].remaining_owed, '1250');
  assert.equal(view.body.acceptance_summary.evaluations[0].remaining_owed_mismatch, true);
});

test('possession, invalid agent_id, privacy stripping, and receipt bytes stay unchanged', async () => {
  enableFlag('1');
  const noSession = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }));
  assert.equal(noSession.status, 401);

  const badId = await json(await fetch(`${base}/v1/agents/0/book/acceptance`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(badId.status, 400);
  assert.equal(badId.body.error, 'invalid_agent_id');

  const jws = receiptJws();
  const before = jws;
  const malformed = await postAcceptance(identity, {
    ...(await signedAcceptance({ row_nonce: '17'.repeat(32) })),
    buyer_sig: '0x1234',
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, 'signer_scheme_unsupported');

  const written = await postAcceptance(identity, await signedAcceptance({ receipt_jws: jws, row_nonce: '15'.repeat(32) }));
  assert.equal(written.status, 200, written.text);
  assert.equal(engine.receiptRefFromJws(before), written.body.row.receipt_ref);
  assert.equal(before, jws);

  const leaked = engine.stripPrivateAcceptanceFields({
    schema: 'chit402.buyer_acceptance.v1',
    payer: '0xdead',
    session: 'sess',
    proof: 'p',
    payer_wallet: '0xdead',
    nested: { payer_wallet: '0xabc', keep: 1 },
  });
  assert.equal(leaked.payer, undefined);
  assert.equal(leaked.session, undefined);
  assert.equal(leaked.proof, undefined);
  assert.equal(leaked.payer_wallet, undefined);
  assert.equal(leaked.nested.payer_wallet, undefined);
  assert.equal(leaked.nested.keep, 1);

  const badSig = engine.recoverEip712Signer(
    engine.ACCEPTANCE_DOMAIN,
    engine.ACCEPTANCE_TYPES,
    engine.acceptanceTypedMessage({
      receipt_ref: 'aa'.repeat(32),
      payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
      received_digest: RECEIVED,
      window_s: 0,
      signed_at: 1,
      row_nonce: NONCE,
    }),
    '0x1234',
  );
  assert.equal(badSig.ok, false);
  assert.equal(badSig.error, 'signer_scheme_unsupported');
});

test('dispute without acceptance may point at receipt_ref and GET fails closed when RPC cannot check', async () => {
  enableFlag('1');
  const jws = receiptJws({ offer_window_s: 10 });
  const receiptRef = engine.receiptRefFromJws(jws);
  const disputeFields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    points_to: receiptRef,
    reason: 'output_missing',
    row_nonce: '16'.repeat(32),
  };
  const disputeSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(disputeFields),
  );
  const disputed = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/dispute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      receipt_jws: jws,
      ...disputeFields,
      buyer_sig: disputeSig,
    }),
  }));
  assert.equal(disputed.status, 200, disputed.text);

  live.failRpc = true;
  installReader();
  const read = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(read.status, 502);
  assert.equal(read.body.error, 'COULD_NOT_CHECK');

  const book = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: identity.session }),
  }));
  assert.equal(book.status, 502);
  assert.equal(book.body.error, 'COULD_NOT_CHECK');
});

test('authorizationFromReceipt recomputes authorizer and nonce from logs', () => {
  const authorizer = buyer.address.toLowerCase();
  const receipt = {
    logs: [
      {
        address: USDC,
        topics: [
          ethers.id('AuthorizationUsed(address,bytes32)'),
          `0x${'0'.repeat(24)}${authorizer.slice(2)}`,
          AUTH_NONCE,
        ],
        data: '0x',
        logIndex: '0x2',
      },
      {
        address: USDC,
        topics: [
          ethers.id('Transfer(address,address,uint256)'),
          `0x${'0'.repeat(24)}${authorizer.slice(2)}`,
          `0x${'0'.repeat(24)}${'22'.repeat(20)}`,
        ],
        data: '0x7d0',
        logIndex: '0x3',
      },
    ],
  };
  const extracted = chain.authorizationFromReceipt(receipt, { log_index: 3 });
  assert.ok(extracted);
  assert.equal(extracted.authorizationKey.authorizer, authorizer);
  assert.equal(extracted.authorizationKey.nonce, AUTH_NONCE);
  assert.equal(extracted.authorizationKey.chainId, 8453);
  assert.equal(extracted.authorizationKey.token, USDC);
  assert.equal(extracted.amount, '2000');
  assert.equal(extracted.payee, `0x${'22'.repeat(20)}`);

  const unpaired = {
    logs: [
      receipt.logs[0],
      {
        ...receipt.logs[1],
        topics: [
          ethers.id('Transfer(address,address,uint256)'),
          `0x${'0'.repeat(24)}${'99'.repeat(20)}`,
          `0x${'0'.repeat(24)}${'22'.repeat(20)}`,
        ],
      },
    ],
  };
  let unpairedExtracted = 'unset';
  assert.doesNotThrow(() => {
    unpairedExtracted = chain.authorizationFromReceipt(unpaired, { log_index: 3 });
  });
  assert.equal(unpairedExtracted, null);

  const otherToken = {
    logs: receipt.logs.map((log) => ({ ...log, address: `0x${'11'.repeat(20)}` })),
  };
  assert.equal(chain.authorizationFromReceipt(otherToken, { log_index: 3 }), null);
});

test('canonical helpers reject illegal shapes used on the money path', () => {
  assert.equal(engine.canonicalAmount('-1'), null);
  assert.equal(engine.canonicalAmount('01'), null);
  assert.equal(engine.canonicalAmount('0'), '0');
  assert.equal(engine.isZeroDigest('00'.repeat(32)), true);
  assert.equal(engine.canonicalAgentId('01'), null);
  assert.equal(engine.canonicalAgentId('1'), '1');
  assert.equal(engine.validateAcceptanceInput({ outcome: 'accept' }).ok, false);
  assert.equal(engine.validateDisputeInput({ reason: 'nope' }).ok, false);
  assert.equal(engine.validateReversalInput({ kind: 'shortfall', amount: '-5', points_to: 'aa'.repeat(32) }).error, 'invalid_amount');
  const digest = crypto.createHash('sha256').update('jws-bytes').digest('hex');
  assert.equal(engine.receiptRefFromJws('jws-bytes'), digest);
});

test('prefixed receipt refs, bound disputes, unique settlements, and concurrent nonce writes', async () => {
  enableFlag('1');
  const prefixedBody = await signedAcceptance({
    receiptClaims: { paymentRef: `base:${TX}` },
    row_nonce: '21'.repeat(32),
  });
  const prefixed = await postAcceptance(identity, prefixedBody);
  assert.equal(prefixed.status, 200, prefixed.text);

  const mismatchDisputeFields = {
    receipt_ref: prefixed.body.row.receipt_ref,
    payment_ref: { chain_id: 8453, tx_hash: TX_REV, log_index: 1 },
    points_to: prefixed.body.row.row_digest,
    reason: 'wrong_model',
    row_nonce: '22'.repeat(32),
  };
  const mismatchSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(mismatchDisputeFields),
  );
  const mismatched = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/dispute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      ...mismatchDisputeFields,
      buyer_sig: mismatchSig,
    }),
  }));
  assert.equal(mismatched.status, 400);
  assert.equal(mismatched.body.error, 'payment_ref_mismatch');

  const reuse = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: prefixed.body.row.row_digest,
      kind: 'reversal',
      amount: '2000',
      tx_hash: TX,
      log_index: 3,
    }),
  }));
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error, 'reversal_reuses_payment');

  const firstRev = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: prefixed.body.row.row_digest,
      kind: 'shortfall',
      amount: '500',
      tx_hash: TX_REV,
      log_index: 1,
      row_nonce: '23'.repeat(32),
    }),
  }));
  assert.equal(firstRev.status, 200, firstRev.text);
  const dupRev = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: prefixed.body.row.row_digest,
      kind: 'shortfall',
      amount: '500',
      remaining_owed: '1',
      tx_hash: TX_REV,
      log_index: 1,
      row_nonce: '24'.repeat(32),
    }),
  }));
  assert.equal(dupRev.status, 409);
  assert.equal(dupRev.body.error, 'settlement_already_recorded');
  const replayRev = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: prefixed.body.row.row_digest,
      kind: 'shortfall',
      amount: '500',
      tx_hash: TX_REV,
      log_index: 1,
      row_nonce: '23'.repeat(32),
    }),
  }));
  assert.equal(replayRev.status, 200, replayRev.text);
  assert.equal(replayRev.body.idempotent, true);

  const [one, two] = await Promise.all([
    postAcceptance(identity, prefixedBody),
    postAcceptance(identity, prefixedBody),
  ]);
  assert.equal(one.status, 200, one.text);
  assert.equal(two.status, 200, two.text);
  assert.equal(store.readBuyerAcceptanceRows(identity.agent_id, storeOpts()).filter((row) => row.row_nonce === '21'.repeat(32)).length, 1);
});

test('dispute recorded before acceptance keeps the acceptance amount on re-sum', async () => {
  enableFlag('1');
  const jws = receiptJws();
  const receiptRef = engine.receiptRefFromJws(jws);
  const disputeFields = {
    receipt_ref: receiptRef,
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 3 },
    points_to: receiptRef,
    reason: 'output_missing',
    row_nonce: '26'.repeat(32),
  };
  const disputeSig = await buyer.signTypedData(
    engine.DISPUTE_DOMAIN,
    engine.DISPUTE_TYPES,
    engine.disputeTypedMessage(disputeFields),
  );
  const disputed = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/dispute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: identity.session,
      receipt_jws: jws,
      ...disputeFields,
      buyer_sig: disputeSig,
    }),
  }));
  assert.equal(disputed.status, 200, disputed.text);

  const accepted = await postAcceptance(identity, await signedAcceptance({
    receipt_jws: jws,
    row_nonce: '27'.repeat(32),
  }));
  assert.equal(accepted.status, 200, accepted.text);

  const resolved = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/resolution`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: disputed.body.row.row_digest,
      resolution: 'rejected',
      evidence_digest: '13'.repeat(32),
    }),
  }));
  assert.equal(resolved.status, 200, resolved.text);

  const reversed = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance/reversal`, {
    method: 'POST',
    headers: issuerHeaders(),
    body: JSON.stringify({
      session: identity.session,
      points_to: accepted.body.row.row_digest,
      kind: 'shortfall',
      amount: '500',
      tx_hash: TX_REV,
      log_index: 1,
    }),
  }));
  assert.equal(reversed.status, 200, reversed.text);

  const view = await json(await fetch(`${base}/v1/agents/${identity.agent_id}/book/acceptance`, {
    headers: { 'x-xfuel-session': identity.session },
  }));
  assert.equal(view.status, 200);
  assert.equal(view.body.acceptance_summary.evaluations[0].remaining_owed, '1500');
});
