/**
 * Targeted assertions for remaining buyer-acceptance mutants.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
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
const { syntheticIssuerKey } = await import('./fixtures/slot-typing/synthetic-key.mjs');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const holder = fileURLToPath(new URL('./offline-data/v13-holder.json', import.meta.url));

const TX = `0x${'ab'.repeat(32)}`;
const TX_REV = `0x${'cd'.repeat(32)}`;
const TX_REV2 = `0x${'ef'.repeat(32)}`;
const AUTH_NONCE = `0x${'22'.repeat(32)}`;
const RECEIVED = '33'.repeat(32);
const BLOCK_HASH = `0x${'44'.repeat(32)}`;
const FINAL_HASH = `0x${'55'.repeat(32)}`;
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAYEE = `0x${'22'.repeat(20)}`;
const buyer = new Wallet(`0x${'77'.repeat(32)}`);
const issuer = syntheticIssuerKey('buyer-acceptance survivors');

function signIssuer(payload) {
  const header = { alg: 'ES256', typ: 'chit402-buyer-acceptance+jwt', kid: issuer.kid };
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = `${encoded}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: issuer.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function trust(extra = {}) {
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
    ...extra,
  };
}

function paymentRef() {
  return { chain_id: 8453, tx_hash: TX, log_index: 3 };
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
  };
  const typed = engine.acceptanceTypedMessage(fields);
  const buyer_sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  return seal({
    schema: engine.ACCEPTANCE_SCHEMA,
    agent_id: 7,
    receipt_ref: fields.receipt_ref,
    payment_ref: fields.payment_ref,
    authorizationKey: patch.authorizationKey === null ? undefined : {
      chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE,
    },
    finalized_block: { number: 120, hash: FINAL_HASH },
    payment_block: patch.payment_block === null ? undefined : { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    outcome: 'accept',
    received_digest: fields.received_digest,
    signed_at: fields.signed_at,
    row_nonce: fields.row_nonce,
    signer: buyer.address.toLowerCase(),
    buyer_sig,
    amount: '2000',
    payee: patch.payee === null ? undefined : PAYEE,
    offer_window_s: 90,
    window_s: 0,
  });
}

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
    agent_id: 7,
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
    transfer_from: PAYEE,
    transfer_to: buyer.address.toLowerCase(),
    continues_from: patch.continues_from,
    row_nonce: patch.row_nonce || '14'.repeat(32),
  });
}

function resolutionRow(pointsTo, patch = {}) {
  return seal({
    schema: engine.RESOLUTION_SCHEMA,
    agent_id: 7,
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    points_to: pointsTo,
    resolution: patch.resolution || 'maybe',
    evidence_digest: '44'.repeat(32),
    row_nonce: '13'.repeat(32),
  });
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-acc-surv-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

function runCli(args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

function livePayment() {
  return {
    found: true,
    extracted: {
      authorizationKey: { chainId: 8453, token: USDC, authorizer: buyer.address.toLowerCase(), nonce: AUTH_NONCE },
      amount: '2000',
      payee: PAYEE,
      transfer: { token: USDC, from: buyer.address.toLowerCase(), to: PAYEE, amount: '2000', log_index: 3 },
    },
    code: '0x',
    status: 1,
    receipt: { status: '0x1', blockHash: BLOCK_HASH },
    payment_block: { number: 100, hash: BLOCK_HASH, timestamp: 1_700_000_000 },
    finalized: { number: 120, hash: FINAL_HASH, timestamp: 1_700_000_400 },
  };
}

test('remaining helper and state branches stay pinned', async () => {
  const typed = engine.acceptanceTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: paymentRef(),
    received_digest: RECEIVED,
    window_s: 0,
    signed_at: 1,
    row_nonce: '11'.repeat(32),
  });
  const sig = await buyer.signTypedData(engine.ACCEPTANCE_DOMAIN, engine.ACCEPTANCE_TYPES, typed);
  const badAuthorizer = engine.bindBuyerSignature({
    domain: engine.ACCEPTANCE_DOMAIN,
    types: engine.ACCEPTANCE_TYPES,
    message: typed,
    buyerSig: sig,
    authorizer: 'not-an-address',
  });
  assert.equal(badAuthorizer.ok, false);
  assert.equal(badAuthorizer.error, 'signer_mismatch');

  const dispute = engine.disputeTypedMessage({
    receipt_ref: 'aa'.repeat(32),
    payment_ref: { chain_id: 1, tx_hash: TX, log_index: 7 },
    points_to: 'aa'.repeat(32),
    reason: 'wrong_model',
    row_nonce: '12'.repeat(32),
  });
  assert.equal(dispute.tx_hash, TX);
  assert.equal(dispute.log_index, 7);

  const loose = { schema: engine.ACCEPTANCE_SCHEMA, amount: '1', row_digest: 'zz' };
  assert.equal(engine.rowDigestOf(loose), engine.signedDigestOf(loose));

  const resum = engine.resumsReversalChain([
    { schema: engine.REVERSAL_SCHEMA, amount: '2', block_number: 1, log_index: 1, tx_hash: TX_REV, row_digest: 'a1'.repeat(32) },
    { schema: engine.REVERSAL_SCHEMA, amount: '3', block_number: 2, log_index: 1, tx_hash: TX_REV2, row_digest: 'a2'.repeat(32) },
  ], null);
  assert.equal(resum.verified_sum, '5');
  assert.equal(resum.remaining_owed, '0');
  const emptyResum = engine.resumsReversalChain([], null);
  assert.equal(emptyResum.verified_sum, '0');
  assert.equal(emptyResum.remaining_owed, '0');

  const accepted = await acceptanceRow();
  const byPayment = engine.evaluateAcceptanceState([accepted], { payment_ref: paymentRef() });
  assert.equal(byPayment.state, 'accepted');
  assert.ok(byPayment.payment);
  assert.equal(byPayment.payment.tx_hash, TX);
  assert.ok(byPayment.finality_block);
  assert.equal(byPayment.finality_block.hash, FINAL_HASH);

  const cited = engine.evaluateAcceptanceState([accepted], { receipt_ref: accepted.receipt_ref });
  assert.ok(cited.payment);
  assert.equal(cited.payment.tx_hash, TX);
  const paymentOnly = engine.evaluateAcceptanceState([], { payment_ref: paymentRef() });
  assert.ok(paymentOnly.payment);
  assert.equal(paymentOnly.payment.tx_hash, TX);
  assert.equal(paymentOnly.payment.log_index, 3);

  const orphanResolution = engine.evaluateAcceptanceState([{
    schema: engine.RESOLUTION_SCHEMA,
    points_to: 'ff'.repeat(32),
    row_digest: 'f1'.repeat(32),
  }], { receipt_ref: accepted.receipt_ref, payment_ref: paymentRef() });
  assert.equal(orphanResolution.counted_row_digests.length, 0);

  const disputeRowObj = {
    schema: engine.DISPUTE_SCHEMA,
    receipt_ref: accepted.receipt_ref,
    payment_ref: paymentRef(),
    row_digest: 'd8'.repeat(32),
  };
  const resolution = {
    schema: engine.RESOLUTION_SCHEMA,
    points_to: disputeRowObj.row_digest,
    resolution: 'rejected',
    row_digest: 'd9'.repeat(32),
  };
  const linked = engine.evaluateAcceptanceState([accepted, disputeRowObj, resolution], {
    receipt_ref: accepted.receipt_ref,
  });
  assert.equal(linked.counted_row_digests.includes(resolution.row_digest), true);

  const noReversal = engine.evaluateAcceptanceState([accepted], {
    receipt_ref: accepted.receipt_ref,
    payment_ref: paymentRef(),
    original_amount: '2000',
  });
  assert.equal(noReversal.state, 'accepted');
  assert.equal(noReversal.verified_reversal_sum, '0');
});

test('jwks trust matches a thumbprint when the key has no kid', async () => {
  const row = await acceptanceRow();
  const { kid, ...bare } = issuer.publicJwk;
  const got = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    jwks: { keys: [bare] },
    trustedKids: [issuer.kid],
  });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
});

test('offline library calls stay offline and remaining_owed uses the acceptance amount', async () => {
  const row = await acceptanceRow();
  let called = 0;
  const got = await engine.evaluateBuyerAcceptance({
    rows: [row],
    offline: true,
    reader: async () => {
      called += 1;
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(got.exit_code, 0, JSON.stringify(got));
  assert.equal(got.label, engine.ACCEPTANCE_OFFLINE_LABEL);
  assert.equal(called, 0);

  const rev = reversalRow(row.row_digest, { amount: '500' });
  const reversed = await engine.evaluateBuyerAcceptance({ rows: [row, rev], offline: true, ...trust() });
  assert.equal(reversed.exit_code, 0, JSON.stringify(reversed));
  assert.equal(reversed.remaining_owed, '1500');

  const disputeOnly = await disputeRow('aa'.repeat(32));
  const open = await engine.evaluateBuyerAcceptance({ rows: [disputeOnly], offline: true, ...trust() });
  assert.equal(open.exit_code, 0, JSON.stringify(open));
  assert.equal(open.remaining_owed, '0');
  assert.equal(open.evaluations[0].state, 'disputed');
});

test('invalid verification paths stay exit 1', async () => {
  const accepted = await acceptanceRow();
  const dispute = await disputeRow(accepted.row_digest);
  const otherDispute = await disputeRow(accepted.row_digest, { row_nonce: '22'.repeat(32) });
  const pointsAtDispute = await disputeRow(otherDispute.row_digest, { row_nonce: '23'.repeat(32) });
  const badResolution = resolutionRow(dispute.row_digest);
  const first = reversalRow(accepted.row_digest);
  const cross = reversalRow(accepted.row_digest, {
    agent_id: 8,
    continues_from: first.row_digest,
    tx_hash: TX_REV2,
    log_index: 2,
    block_number: 111,
    row_nonce: '52'.repeat(32),
  });
  const mismatch = reversalRow(dispute.row_digest, {
    continues_from: first.row_digest,
    tx_hash: TX_REV2,
    log_index: 2,
    block_number: 111,
    row_nonce: '53'.repeat(32),
  });
  const badKind = reversalRow(accepted.row_digest, { row_nonce: '54'.repeat(32) });
  badKind.kind = 'refund';
  delete badKind.signed_digest;
  badKind.signed_digest = engine.signedDigestOf(badKind);
  badKind.row_digest = engine.signedDigestOf(badKind);
  badKind.issuer_jws = signIssuer({
    schema: badKind.schema,
    agent_id: badKind.agent_id,
    row_digest: badKind.row_digest,
    received_at: badKind.received_at,
    attests: 'issuer_receive_time',
  });
  const cases = [
    [accepted, otherDispute, pointsAtDispute],
    [accepted, dispute, badResolution],
    [accepted, first, cross],
    [accepted, dispute, first, mismatch],
    [accepted, badKind],
  ];
  for (const rows of cases) {
    const got = await engine.evaluateBuyerAcceptance({ rows, offline: true, ...trust() });
    assert.equal(got.exit_code, 1, JSON.stringify(got));
    assert.equal(got.result, 'invalid');
  }

  const onlineBadPay = await engine.evaluateBuyerAcceptance({
    rows: [seal({ ...accepted, payment_ref: { chain_id: 1, tx_hash: TX, log_index: 3 } })],
    offline: false,
    reader: async () => livePayment(),
    ...trust(),
  });
  assert.equal(onlineBadPay.exit_code, 1);
  assert.equal(onlineBadPay.reason, 'invalid_payment_ref');

  const amountMismatch = await engine.evaluateBuyerAcceptance({
    rows: [accepted, first],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '499', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 110, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(amountMismatch.exit_code, 1);
  assert.equal(amountMismatch.reason, 'amount_mismatch');

  const unbound = await engine.evaluateBuyerAcceptance({
    rows: [accepted, first],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: PAYEE, to: `0x${'99'.repeat(20)}`, amount: '500', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 110, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(unbound.exit_code, 1);
  assert.equal(unbound.reason, 'reversal_not_bound');

  const early = await engine.evaluateBuyerAcceptance({
    rows: [accepted, reversalRow(accepted.row_digest, { block_number: 110 })],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 90, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(early.exit_code, 1);

  const missingPay = await engine.evaluateBuyerAcceptance({
    rows: [accepted],
    offline: false,
    reader: async (req) => (req?.head_only
      ? { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }
      : { found: false, finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } }),
    ...trust(),
  });
  assert.equal(missingPay.exit_code, 1);

  const noPaidCopy = { ...accepted };
  delete noPaidCopy.payment_block;
  const noPaidBlock = seal(noPaidCopy);
  const unsafeRev = reversalRow(noPaidBlock.row_digest);
  const unsafeOrder = await engine.evaluateBuyerAcceptance({
    rows: [noPaidBlock, unsafeRev],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 110, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(unsafeOrder.exit_code, 0, JSON.stringify(unsafeOrder));
  assert.equal(unsafeOrder.evaluations[0].state, 'reversed');

  const beforeRev = reversalRow(noPaidBlock.row_digest, { block_number: 90 });
  const beforeLive = await engine.evaluateBuyerAcceptance({
    rows: [noPaidBlock, beforeRev],
    offline: false,
    reader: async (req) => {
      if (req?.head_only) return { finalized: { number: 120, hash: FINAL_HASH, timestamp: 2 } };
      if (String(req.tx_hash).toLowerCase() === TX_REV) {
        return {
          found: true,
          transfer: { token: USDC, from: PAYEE, to: buyer.address.toLowerCase(), amount: '500', log_index: 1 },
          status: 1,
          receipt: { status: '0x1', blockHash: `0x${'66'.repeat(32)}` },
          payment_block: { number: 90, hash: `0x${'66'.repeat(32)}`, timestamp: 2 },
          finalized: { number: 120, hash: FINAL_HASH, timestamp: 3 },
        };
      }
      return livePayment();
    },
    ...trust(),
  });
  assert.equal(beforeLive.exit_code, 1);
  assert.equal(beforeLive.reason, 'reversal_before_payment');
});

test('duplicate JSON and CLI acceptance output stay fail-closed', async () => {
  assert.equal(engine.parseBuyerAcceptanceText('{"rows":[],"rows":[]}').ok, false);
  const bad = writeTemp('bad.json', '{');
  const parsed = runCli(['--offline', '--json', '--acceptance-rows', bad]);
  assert.equal(parsed.status, 1);
  const body = JSON.parse(parsed.stdout);
  assert.equal(body.exit_code, 1);
  assert.equal(body.acceptance.remaining_owed_mismatch, false);
  assert.equal(body.label, null);

  const row = await acceptanceRow();
  const rows = writeTemp('rows.json', [row]);
  const standalone = runCli(['--offline', '--json', '--acceptance-rows', rows]);
  assert.equal(standalone.status, 1);
  assert.equal(JSON.parse(standalone.stdout).acceptance.exit_code, 1);

  const empty = writeTemp('empty.json', []);
  const emptyRun = runCli(['--offline', '--json', '--acceptance-rows', empty]);
  assert.equal(emptyRun.status, 0, emptyRun.stderr + emptyRun.stdout);
  const emptyBody = JSON.parse(emptyRun.stdout);
  assert.equal(emptyBody.exit_code, 0);
  assert.equal(emptyBody.label, 'ACCEPTANCE_SIGNED_NOT_CHAIN_CHECKED');
  const emptyHuman = runCli(['--offline', '--acceptance-rows', empty]);
  assert.equal(emptyHuman.status, 0);
  assert.match(emptyHuman.stdout, /VERIFIED/);
  assert.equal(emptyHuman.stdout.trim().startsWith('{'), false);

  const voucher = writeTemp('voucher.json', { schema: 'chit402.voucher_evidence.v1', rows: [] });
  const voucherOnly = runCli(['--offline', '--json', '--voucher-evidence', voucher]);
  assert.equal(voucherOnly.status, 0, voucherOnly.stderr + voucherOnly.stdout);
  assert.equal(JSON.parse(voucherOnly.stdout).exit_code, 0);

  const both = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--acceptance-rows', rows]);
  assert.equal(both.status, 1);
  const bothBody = JSON.parse(both.stdout);
  assert.equal(bothBody.exit_code, 1);
  assert.equal(bothBody.reason, bothBody.acceptance.reason);

  const bothOk = runCli(['--offline', '--json', '--voucher-evidence', voucher, '--acceptance-rows', empty]);
  assert.equal(bothOk.status, 0, bothOk.stderr + bothOk.stdout);
  assert.equal(JSON.parse(bothOk.stdout).exit_code, 0);

  const publicReceipt = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
  const receiptCouldNot = runCli([publicReceipt, '--offline', '--json', '--acceptance-rows', empty]);
  assert.equal(receiptCouldNot.status, 2, receiptCouldNot.stderr + receiptCouldNot.stdout);
  assert.equal(JSON.parse(receiptCouldNot.stdout).exit_code, 2);
  assert.equal(JSON.parse(receiptCouldNot.stdout).acceptance.exit_code, 0);

  const bothHuman = runCli(['--offline', '--voucher-evidence', voucher, '--acceptance-rows', empty]);
  assert.equal(bothHuman.status, 0);
  assert.equal(bothHuman.stdout.trim().startsWith('{'), false);
  assert.match(bothHuman.stdout, /VERIFIED/);

  const combined = runCli([holder, '--offline', '--json', '--acceptance-rows', rows]);
  assert.equal(combined.status, 1);
  const combinedBody = JSON.parse(combined.stdout);
  assert.equal(combinedBody.exit_code, 1);
  assert.equal(combinedBody.acceptance.exit_code, 1);

  const human = runCli([holder, '--offline', '--acceptance-rows', rows]);
  assert.equal(human.status, 1);
  assert.match(human.stdout, /INVALID/);
  assert.equal(human.stdout.includes('{'), false);

  const receiptVoucher = runCli([holder, '--offline', '--json', '--voucher-evidence', voucher]);
  JSON.parse(receiptVoucher.stdout);
  const receiptVoucherHuman = runCli([holder, '--offline', '--voucher-evidence', voucher]);
  assert.equal(receiptVoucherHuman.stdout.trim().startsWith('{'), false);

  const receiptEmpty = runCli([holder, '--offline', '--json', '--acceptance-rows', empty]);
  assert.equal(receiptEmpty.status, 1);
  const receiptEmptyBody = JSON.parse(receiptEmpty.stdout);
  assert.equal(receiptEmptyBody.acceptance.exit_code, 0);
  assert.equal(receiptEmptyBody.exit_code, 1);

  const receiptEmptyHuman = runCli([holder, '--offline', '--acceptance-rows', empty]);
  assert.equal(receiptEmptyHuman.status, 1);
  assert.equal(receiptEmptyHuman.stdout.trim().startsWith('{'), false);

  const historyDup = writeTemp('history.json', '{"entries":[],"entries":[]}');
  const historyRun = runCli(['--offline', '--json', '--acceptance-rows', empty, '--issuer-history', historyDup]);
  assert.equal(historyRun.status, 1, historyRun.stderr + historyRun.stdout);
  assert.equal(JSON.parse(historyRun.stdout).exit_code, 1);
  assert.equal(JSON.parse(historyRun.stdout).acceptance.reason, 'issuer_history_invalid');
});
