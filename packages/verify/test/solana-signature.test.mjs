/**
 * Solana signatures are 64 decoded bytes. A character window is not enough.
 */
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { test } from 'node:test';
await import('./dist-built.mjs');

import { receiptLeafHash } from '../dist/eip712.js';
import { deriveJoin, evaluateIdentity } from '../dist/identity-rows.js';
import { evaluateLineage, lineageExitCode } from '../dist/lineage-rows.js';
import { jcsCanonicalize } from '../dist/jcs.js';
import { withOffline } from '../dist/offline.js';
import { checkPublicReceiptClaims } from '../dist/public-attestation.js';
import { verifyPublicPayment } from '../dist/public-payment.js';
import { paymentRefCluster } from '../dist/solana-transfer-ix.js';
import { decodeBase58, isSolanaSignature } from '../dist/solana-signature.js';
import { isSolanaSignatureRef } from '../dist/anchor-witness.js';
import { paymentBindingErrors } from '../dist/v11-receipt.js';
import { evaluateVoucherEvidenceOffline } from '../dist/voucher-evidence.js';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

const REAL_SIG = '2SRc9yppZtsLBJMDEiTgSMs743ZCdWmZiL1hM5FFX9x98LkTDzUx84Sxomt6bbhL4oCo6LK7j5uSjLnHPs1GVLRN';
const SVM_CHANNEL = '6nrw46LjwSVeyCTRQYJ4KBaCsZqjM4ZqajsPhdWcG97C';
const SVM_PAYER = 'E6TfVNynPrffpkssHAkLyBFcHebo4q3R631c1oT8H5mh';
const SVM_RECIPIENT = '58Qo8QTJ1Sd4aXSygwAeBLNL3VrXRmfUCceB6b5RJCx6';
const SVM_ASSET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const TASK = 'xfuel-00000000-0000-4000-8000-0000000000aa';
const ROW = 'ab'.repeat(32);
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);
const BOOK = 'ab'.repeat(16);

const ROWS = [
  { name: "'5' x 64 decodes to 47 bytes", value: '5'.repeat(64), ok: false },
  { name: "'1' x 63 + '2' decodes to 64 bytes", value: `${'1'.repeat(63)}2`, ok: true },
  { name: "'5' x 88 decodes to 64 bytes", value: '5'.repeat(88), ok: true },
  { name: "'5' x 89 decodes to 65 bytes", value: '5'.repeat(89), ok: false },
  { name: "'5' x 87 + '0' is not base58", value: `${'5'.repeat(87)}0`, ok: false },
  { name: 'a real 64-byte signature', value: REAL_SIG, ok: true },
];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function signBytes(bytes, typ, key) {
  const encoded = Buffer.from(JSON.stringify({ alg: 'ES256', typ, kid: key.kid })).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function historyEntry(key) {
  return {
    kid: key.kid,
    jwk: key.publicJwk,
    alg: 'ES256',
    not_before: '2020-01-01T00:00:00Z',
    not_after: null,
    status: 'active',
    revoked_at: null,
  };
}

function holder({ key, taskId = TASK, rowHash = ROW, ref, asset = SVM_ASSET, payer = SVM_PAYER, gross = '2000' }) {
  const claims = {
    task_id: taskId,
    payload_version: 7,
    iat: IAT,
    payment: { rail: 'usdc', ref, asset, gross_amount: gross },
    caller_binding: { payer_wallet: payer },
  };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId,
    row_hash: rowHash,
    payment: claims.payment,
    caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signBytes(JSON.stringify(claims), 'chit402-receipt+jwt', key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt', key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
  };
}

function voucherDoc(sig) {
  return {
    schema: 'chit402.voucher_evidence.v1',
    rows: [
      {
        kind: 'voucher_claim',
        network: SOL_NETWORK,
        extra: { commitmentId: `${SVM_CHANNEL}:2000` },
        payer: SVM_PAYER,
        recipient: SVM_RECIPIENT,
        asset: SVM_ASSET,
        transaction: '',
      },
      {
        kind: 'channel_sweep',
        network: SOL_NETWORK,
        channel_id: SVM_CHANNEL,
        settled_delta: '2000',
        claimed_watermark_before: '0',
        claimed_watermark_after: '2000',
        payout_tx: sig,
        recipient: SVM_RECIPIENT,
        asset: SVM_ASSET,
      },
    ],
  };
}

function publicClaims(sig) {
  return {
    attested_at: '2026-10-17T18:30:00.000Z',
    iss: 'chit402',
    issued_at: '2026-10-17T18:29:00.000Z',
    log: { epoch: 1, leaf_hash: 'ab'.repeat(32), leaf_index: 1 },
    payment: {
      asset: SVM_ASSET,
      gross_amount: '2000',
      payee: SVM_RECIPIENT,
      rail: 'usdc',
      ref: `solana:${sig}`,
      settled_amount: '2000',
    },
    task_id: TASK,
  };
}

function identityRow(leaf, key, patch = {}) {
  const body = {
    schema: 'x402.identity_row.v1',
    row_version: 1,
    row_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    receipt_hash: leaf,
    payment_key: {
      chain_id: SOL_NETWORK,
      tx_ref: REAL_SIG,
      asset: SVM_ASSET,
      payer: SVM_PAYER,
      auth_nonce: null,
    },
    source: { kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}`, impl: null },
    subject: {
      kind: 'wallet',
      id: SVM_PAYER,
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: SVM_PAYER },
    },
    read_position: {
      form: 'observed_offchain',
      observer_id: 'did:web:example.test',
      observed_at: '2024-06-01T00:00:00Z',
      statement_hash: 'cd'.repeat(32),
    },
    verdict: 'holds',
    reason: null,
    freshness: { reference: 'settlement_position', max_lag_blocks: null, max_lag_slots: null, max_age_seconds: null },
    policy_hash: 'ee'.repeat(32),
    evidence: { class: 'issuer_observed', digest: 'ff'.repeat(32), raw_ref: null },
    supersedes_row_id: null,
    ...patch,
  };
  const canonical = jcsCanonicalize(body);
  return {
    ...body,
    row_hash: sha256(canonical),
    signature: { alg: 'ES256', kid: key.kid, jws: signBytes(canonical, 'chit402-identity-row+jwt', key) },
  };
}

async function lineageFor(sig) {
  const key = syntheticIssuerKey('solana-signature lineage');
  const history = { entries: [historyEntry(key)] };
  const parentTask = 'xfuel-00000000-0000-4000-8000-0000000000a1';
  const childTask = 'xfuel-00000000-0000-4000-8000-0000000000a2';
  const parentRow = '11'.repeat(32);
  const childRow = '22'.repeat(32);
  const parent = holder({
    key,
    taskId: parentTask,
    rowHash: parentRow,
    ref: `base:0x${'aa'.repeat(32)}`,
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    payer: '0x253695Ff2DAa549980D9181B962d042B73A5e499',
  });
  const child = holder({
    key,
    taskId: childTask,
    rowHash: childRow,
    ref: `solana:${sig}`,
  });
  const parentHash = receiptLeafHash(parentTask, parentRow);
  const childHash = receiptLeafHash(childTask, childRow);
  const edgeBody = {
    schema: 'x402.lineage_row.v1',
    row_version: 1,
    edge_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    relation: 'delegated_spend',
    timing: 'settlement_adjacent',
    parent: {
      receipt_hash: parentHash,
      task_id: parentTask,
      book_ref: BOOK,
      payment_key: {
        chain_id: 'eip155:8453',
        tx_ref: `0x${'aa'.repeat(32)}`,
        asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        payer: '0x253695ff2daa549980d9181b962d042b73a5e499',
        auth_nonce: null,
      },
    },
    child: {
      receipt_hash: childHash,
      task_id: childTask,
      book_ref: BOOK,
      payment_key: {
        chain_id: SOL_NETWORK,
        tx_ref: sig,
        asset: SVM_ASSET,
        payer: SVM_PAYER,
        auth_nonce: null,
      },
    },
    cross_book: false,
    parent_consent: 'same_book',
    anchor_ref: null,
  };
  const canonical = jcsCanonicalize(edgeBody);
  const edge = {
    ...edgeBody,
    row_hash: sha256(canonical),
    signature: { alg: 'ES256', kid: key.kid, jws: signBytes(canonical, 'chit402-lineage-row+jwt', key) },
  };
  const report = await evaluateLineage({
    offline: true,
    history,
    bundle: {
      schema: 'x402.lineage_bundle.v1',
      bundle_version: 1,
      root_receipt_hash: parentHash,
      exported_at: '2024-06-02T00:00:00Z',
      receipts: [
        { receipt_hash: parentHash, receipt: parent },
        { receipt_hash: childHash, receipt: child },
      ],
      edges: [edge],
      opaque_nodes: [],
    },
  });
  return { ...report, exit_code: lineageExitCode(report) };
}

test('decodeBase58 pins the decoded bytes of a known signature', () => {
  const decoded = decodeBase58(REAL_SIG);
  assert.deepEqual(Array.from(decoded ?? []), [
    71, 241, 32, 105, 138, 139, 4, 150, 120, 3, 122, 2, 152, 138, 172, 140,
    109, 189, 223, 223, 180, 80, 252, 42, 8, 204, 229, 83, 162, 12, 62, 52,
    174, 204, 79, 198, 101, 1, 207, 249, 111, 5, 3, 112, 247, 248, 117, 162,
    199, 252, 195, 43, 49, 210, 239, 160, 79, 175, 37, 83, 46, 202, 237, 1,
  ]);
  assert.deepEqual(Array.from(decodeBase58('1'.repeat(64)) ?? []), Array(64).fill(0));
});

test('a public payment ref whose 7-character prefix is not solana: is an unsupported rail', async () => {
  const input = (ref) => ({
    ref,
    asset: SVM_ASSET,
    payee: SVM_RECIPIENT,
    settledAmount: '2000',
  });
  for (const prefix of ['solanX:', 'xxxxxx:']) {
    const got = await withOffline(true, () => verifyPublicPayment(input(`${prefix}${REAL_SIG}`)));
    assert.equal(got.reason, 'public_rail_unsupported', prefix);
  }
});

test('isSolanaSignature decodes base58 and requires 64 bytes', () => {
  for (const row of ROWS) {
    assert.equal(isSolanaSignature(row.value), row.ok, row.name);
    assert.equal(isSolanaSignatureRef(row.value), row.ok, row.name);
  }
  assert.equal(decodeBase58('5'.repeat(64))?.length, 47);
  assert.equal(decodeBase58(`${'1'.repeat(63)}2`)?.length, 64);
  assert.equal(decodeBase58('5'.repeat(88))?.length, 64);
  assert.equal(decodeBase58('5'.repeat(89))?.length, 65);
  assert.equal(decodeBase58(`${'5'.repeat(87)}0`), null);
  assert.equal(decodeBase58('1'.repeat(64))?.length, 64);
  assert.equal(isSolanaSignature('1'.repeat(64)), true);
  for (const bad of [null, undefined, 12, {}, [], '', '0OIl', '5'.repeat(63)]) {
    assert.equal(isSolanaSignature(bad), false, String(bad));
  }
  const started = Date.now();
  assert.equal(isSolanaSignature('5'.repeat(200_000)), false);
  assert.equal(isSolanaSignature('1'.repeat(200_000)), false);
  assert.ok(Date.now() - started < 1000, 'a long input must fail without a full decode');
});

test('voucher payout_tx requires a 64-byte Solana signature', () => {
  for (const row of ROWS) {
    const got = evaluateVoucherEvidenceOffline(voucherDoc(row.value));
    if (row.ok) {
      assert.notEqual(got.reason, 'voucher_sweep_tx_invalid', row.name);
      assert.equal(got.exit_code, 0, `${row.name}: ${JSON.stringify(got)}`);
    } else {
      assert.equal(got.reason, 'voucher_sweep_tx_invalid', row.name);
    }
  }
  assert.equal(evaluateVoucherEvidenceOffline(voucherDoc(12)).reason, 'voucher_sweep_tx_invalid');
  assert.equal(evaluateVoucherEvidenceOffline(voucherDoc('0')).reason, 'voucher_sweep_tx_invalid');
});

test('public payment refs keep the solana: prefix and require 64 decoded bytes', async () => {
  const input = (sig) => ({
    ref: typeof sig === 'string' ? `solana:${sig}` : sig,
    asset: SVM_ASSET,
    payee: SVM_RECIPIENT,
    settledAmount: '2000',
  });
  for (const row of ROWS) {
    const got = await withOffline(true, () => verifyPublicPayment(input(row.value)));
    if (row.ok) {
      assert.notEqual(got.reason, 'public_rail_unsupported', row.name);
    } else {
      assert.equal(got.reason, 'public_rail_unsupported', row.name);
    }
  }
  assert.equal((await verifyPublicPayment(input(''))).reason, 'public_rail_unsupported');
  assert.equal((await verifyPublicPayment({ ...input(REAL_SIG), ref: REAL_SIG })).reason, 'public_rail_unsupported');
  assert.equal((await verifyPublicPayment({ ...input(REAL_SIG), ref: null })).reason, 'public_rail_unsupported');
});

test('paymentRefCluster requires a 64-byte Solana signature', () => {
  for (const row of ROWS) {
    const main = paymentRefCluster(`solana:${row.value}`);
    const dev = paymentRefCluster(`solana-devnet:${row.value}`);
    if (row.ok) {
      assert.equal(main?.signature, row.value, row.name);
      assert.equal(dev?.signature, row.value, row.name);
    } else {
      assert.equal(main, null, row.name);
      assert.equal(dev, null, row.name);
    }
  }
  assert.equal(paymentRefCluster('solana:'), null);
  assert.equal(paymentRefCluster(''), null);
  assert.equal(paymentRefCluster(null), null);
});

test('public attestation refs require a 64-byte Solana signature', () => {
  for (const row of ROWS) {
    const got = checkPublicReceiptClaims(publicClaims(row.value));
    if (row.ok) assert.equal(got.ok, true, `${row.name}: ${got.detail}`);
    else {
      assert.equal(got.ok, false, row.name);
      assert.equal(got.detail, 'payment.ref', row.name);
    }
  }
  assert.equal(checkPublicReceiptClaims(publicClaims('')).detail, 'payment.ref');
  const missing = publicClaims(REAL_SIG);
  missing.payment.ref = 12;
  assert.equal(checkPublicReceiptClaims(missing).detail, 'payment.ref');
});

test('identity payment refs and Solana read positions require 64 decoded bytes', () => {
  const key = syntheticIssuerKey('solana-signature identity');
  const history = { entries: [historyEntry(key)] };
  for (const row of ROWS) {
    const receipt = holder({ key, ref: `solana:${row.value}` });
    const join = deriveJoin(receipt, { history, jwks: null }, null, true);
    assert.equal(join.hard, false, row.name);
    assert.equal(join.payment?.txRef ?? null, row.ok ? row.value : null, row.name);

    const leaf = receiptLeafHash(TASK, ROW);
    const signed = holder({ key, ref: `solana:${REAL_SIG}` });
    const position = {
      form: 'solana',
      cluster: SOL_NETWORK,
      slot: 20,
      signature: row.value,
      block_hash: '1'.repeat(32),
      tx_index: 1,
      instruction_index: 0,
    };
    const evaluated = evaluateIdentity({
      rows: [identityRow(leaf, key, {
        payment_key: {
          chain_id: SOL_NETWORK,
          tx_ref: REAL_SIG,
          asset: SVM_ASSET,
          payer: SVM_PAYER,
          auth_nonce: null,
        },
        read_position: position,
      })],
      receipt: signed,
      history,
      offline: true,
    });
    if (row.ok) assert.notEqual(evaluated.reason, 'invalid_row_schema', row.name);
    else assert.equal(evaluated.reason, 'invalid_row_schema', `${row.name}: ${JSON.stringify(evaluated)}`);
  }
});

test('lineage payment refs require a 64-byte Solana signature', async () => {
  for (const row of ROWS) {
    const got = await lineageFor(row.value);
    if (row.ok) {
      assert.equal(got.exit_code, 0, `${row.name}: ${JSON.stringify(got)}`);
    } else {
      assert.notEqual(got.exit_code, 0, `${row.name}: ${JSON.stringify(got)}`);
    }
  }
});

test('v11 Solana payment_tx requires 64 decoded bytes', () => {
  const payload = (tx) => ({
    chain: 'solana',
    payment_tx: tx,
    pay_to: SVM_RECIPIENT,
    payer: SVM_PAYER,
    amount_gross: '2000',
    amount_settled: '2000',
  });
  for (const row of ROWS) {
    const errors = paymentBindingErrors(payload(row.value));
    if (row.ok) assert.equal(errors.includes('payment_unbound:payment_tx'), false, row.name);
    else assert.equal(errors.includes('payment_unbound:payment_tx'), true, row.name);
  }
  assert.equal(paymentBindingErrors(payload('')).includes('payment_unbound:payment_tx'), true);
  assert.equal(paymentBindingErrors(payload(null)).includes('payment_unbound:payment_tx'), true);
});
