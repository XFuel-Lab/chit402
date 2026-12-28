/**
 * /book Phase 2: proof strip, review writes, dispute pack, linked refunds,
 * and cream weekly login removal. Offline. Dummy session strings. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FLAG_NOTE_HASH_HINT,
  PACK_UNAVAILABLE,
  REVIEW_IMMUTABLE,
  REVIEW_LOAD_FAILED,
  REVIEW_SAVE_FAILED,
  REVIEW_UNAVAILABLE,
  acceptanceReadRequest,
  acceptanceRowsForReceipt,
  acceptanceTypedData,
  acceptanceWriteRequest,
  acceptedState,
  approveBody,
  buildProofStrip,
  checkHrefForReceipt,
  disputePackFilename,
  disputePackRequest,
  disputeTypedData,
  downloadJsonFile,
  fetchAcceptanceView,
  fetchAcceptances,
  fetchDisputePack,
  fetchDisputePacket,
  flagBody,
  flagOffStatus,
  hasSharedTxSiblings,
  isNonceHex,
  isRefundRecord,
  isRefundRow,
  linkedRefundInfo,
  packErrorMessage,
  paidOnceState,
  paymentLogIndexOf,
  paymentRefFromPacket,
  paymentTxOf,
  pointsToForFlag,
  proofStrip,
  proofStripState,
  randomNonceHex,
  receiptJwsFromPacket,
  reviewErrorMessage,
  sanitizeDisputePackFilename,
  sanitizeReceiptId,
  saveAcceptanceReview,
  sha256HexUtf8,
  submitAcceptance,
  txHashFromPaymentRef,
  validateDisputePack,
  verifiedOfflineState,
} from '../src/lib/bookPhase2.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EM = '\u2014';
const SESSION = 'sess-dummy-phase2';
const TX = `0x${'ab'.repeat(32)}`;
const TX_B = `0x${'cd'.repeat(32)}`;

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function jsonResponse(status, body, jsonThrows = false) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      if (jsonThrows) throw new Error('bad json');
      return body;
    },
  };
}

function paidRow(extra = {}) {
  return {
    task_id: 'chit-paid-1',
    evidence: 'collected',
    collected: true,
    payment: { ref: `base:${TX}`, amount: '2000', rail: 'base' },
    ...extra,
  };
}

test('proof strip derives paid, verified, and review labels from the receipt row', () => {
  const paid = paidRow();
  const pending = {
    task_id: 'chit-pending-1',
    evidence: 'UNVERIFIED',
    collected: false,
    payment: { ref: '', amount: null, rail: 'stripe' },
  };
  assert.deepEqual(paidOnceState(paid), { key: 'paid', label: 'Paid' });
  assert.deepEqual(verifiedOfflineState(paid), { key: 'ready', label: 'Ready to verify' });
  assert.deepEqual(paidOnceState(pending), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(verifiedOfflineState(pending), { key: 'ready', label: 'Ready to verify' });

  const approved = proofStripState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assert.equal(approved != null, true);
  assert.equal(approved.paidOnce.label, 'Paid');
  assert.equal(approved.verifiedOffline.label, 'Ready to verify');
  assert.equal(approved.accepted.label, 'Approved');
  assert.equal(approved.checkHref, '/check?id=chit-paid-1');
  assert.equal(approved.checkHref.includes(SESSION), false);

  const flagged = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_dispute.v1',
      row_digest: 'cd'.repeat(32),
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assert.equal(flagged != null, true);
  assert.equal(flagged.label, 'Flagged');
  assert.equal(acceptedState(paid, { available: true, acceptance_rows: [] }).label, 'Not reviewed');
  assert.equal(acceptedState(paid, { available: true, loading: true, acceptance_rows: [] }).label, 'Checking review');
  assert.equal(checkHrefForReceipt('chit id/1'), '/check?id=chit%20id%2F1');

  const refundRecord = {
    task_id: 'chit-refund-1',
    act: 'refund',
    evidence: 'refund_owed',
    collected: false,
    refund_status: 'owed',
    payment: { ref: 'base:sample-weekly-refund', amount: '0', rail: 'base' },
  };
  assert.deepEqual(paidOnceState(refundRecord), { key: 'refund', label: 'Refund owed' });
  assert.deepEqual(paidOnceState({
    ...paid,
    refund_status: 'owed',
  }), { key: 'refund', label: 'Paid, refund owed' });

  const receiptA = { task_id: 'a', payment: { ref: `base:${TX}` } };
  const receiptB = { task_id: 'b', payment: { ref: `base:${TX}` } };
  const sharedView = {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '11'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '22'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 2 },
      },
    ],
  };
  assert.equal(acceptedState(receiptA, sharedView, [receiptA, receiptB]).label, 'Not reviewed');
  assert.equal(acceptedState({ ...receiptA, receipt_ref: '11'.repeat(32) }, sharedView, [receiptA, receiptB]).label, 'Approved');
});

test('paid, verify, and acceptance helpers pin every proof-strip branch', () => {
  for (const value of [null, undefined, 'nope']) {
    const paidCall = callSafe(() => paidOnceState(value));
    assert.strictEqual(paidCall.threw, false);
    assert.deepEqual(paidCall.value, { key: 'pending', label: 'Payment pending' });
  }
  assert.deepEqual(paidOnceState({ evidence: 'foreign_ingest', collected: false }), { key: 'paid', label: 'Paid' });
  assert.deepEqual(paidOnceState({ collected: true, evidence: 'UNVERIFIED' }), { key: 'paid', label: 'Paid' });
  assert.deepEqual(paidOnceState({ collected: false, evidence: 'collected' }), { key: 'paid', label: 'Paid' });
  assert.deepEqual(paidOnceState({ collected: false, evidence: 'UNVERIFIED', payment: { ref: TX } }), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(paidOnceState({ evidence: 'policy_blocked', collected: false }), { key: 'blocked', label: 'No payment' });
  assert.deepEqual(paidOnceState({ refund_status: 'owed', collected: false, evidence: 'UNVERIFIED' }), { key: 'refund', label: 'Refund owed' });
  assert.deepEqual(paidOnceState({ refund: { refund_status: 'owed' }, collected: true, evidence: 'collected' }), { key: 'refund', label: 'Paid, refund owed' });
  assert.deepEqual(paidOnceState({ event: 'refund_owed', collected: false }), { key: 'refund', label: 'Refund owed' });

  const verifyNull = callSafe(() => verifiedOfflineState(null));
  assert.strictEqual(verifyNull.threw, false);
  assert.deepEqual(verifyNull.value, { key: 'pending', label: 'Not checked yet' });
  assert.deepEqual(verifiedOfflineState({}), { key: 'pending', label: 'Not checked yet' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', evidence: 'policy_blocked' }), { key: 'pending', label: 'Not checked yet' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', collected: true, evidence: 'collected' }), { key: 'ready', label: 'Ready to verify' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', offline_verified: true }), { key: 'verified', label: 'Verified' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', verified_offline: true }), { key: 'verified', label: 'Verified' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', verification: { ok: true } }), { key: 'verified', label: 'Verified' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', verification: { verified: true } }), { key: 'verified', label: 'Verified' });
  assert.deepEqual(verifiedOfflineState({ task_id: 'x', verification: { ok: false } }), { key: 'ready', label: 'Ready to verify' });

  const paid = paidRow({ payment: { ref: `base:${TX}`, log_index: 1 } });
  assert.equal(acceptedState(paid, null).key, 'unavailable');
  assert.equal(acceptedState(paid, { available: false }).key, 'unavailable');
  assert.equal(acceptedState(paid, { available: true, error: true }).key, 'error');
  assert.equal(acceptedState(paid, { available: true, error: true }).label, 'Could not load review');
  assert.equal(acceptedState(paid, { available: true, loading: true }).label, 'Checking review');

  const reversedView = {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
    acceptance_summary: {
      evaluations: [{
        state: 'reversed',
        reversed: true,
        payment: { tx_hash: TX, log_index: 1 },
      }],
    },
  };
  const reversed = acceptedState(paid, reversedView);
  assert.equal(reversed != null, true);
  assert.equal(reversed.key, 'reversed');
  assert.equal(reversed.label, 'Reversed');
  assert.notEqual(reversed.label, 'Approved');

  const sharedReceipt = {
    task_id: 'shared-a',
    receipt_ref: '11'.repeat(32),
    payment: { ref: `base:${TX}` },
  };
  const sharedSibling = {
    task_id: 'shared-b',
    receipt_ref: '22'.repeat(32),
    payment: { ref: `base:${TX}` },
  };
  const sharedReversed = acceptedState(sharedReceipt, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '11'.repeat(32),
        row_digest: 'aa'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '22'.repeat(32),
        row_digest: 'bb'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 2 },
      },
      {
        schema: 'chit402.buyer_reversal_shortfall.v1',
        points_to: `0x${'aa'.repeat(32)}`,
      },
    ],
    acceptance_summary: {
      evaluations: [
        {
          state: 'reversed',
          reversed: true,
          payment: { tx_hash: TX, log_index: 1 },
          counted_row_digests: ['aa'.repeat(32)],
        },
        {
          state: 'accepted',
          reversed: false,
          payment: { tx_hash: TX, log_index: 2 },
          counted_row_digests: ['bb'.repeat(32)],
        },
      ],
    },
  }, [sharedReceipt, sharedSibling]);
  assert.equal(sharedReversed != null, true);
  assert.equal(sharedReversed.key, 'reversed');
  assert.equal(sharedReversed.label, 'Reversed');
  assert.notEqual(sharedReversed.label, 'Approved');

  const digestOnlyReversed = acceptedState(sharedReceipt, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '11'.repeat(32),
        row_digest: 'aa'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_reversal_shortfall.v1',
        points_to: 'AA'.repeat(32),
      },
    ],
  }, [sharedReceipt, sharedSibling]);
  assert.equal(digestOnlyReversed.label, 'Reversed');

  const acceptedEval = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX, log_index: 1 } }],
    },
  });
  assert.equal(acceptedEval.label, 'Approved');
  const disputedEval = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'disputed', payment: { tx_hash: TX, log_index: 1 } }],
    },
  });
  assert.equal(disputedEval.label, 'Flagged');

  const digest = '11'.repeat(32);
  const resolved = acceptedState(paid, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_dispute.v1',
        row_digest: digest,
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_dispute_resolution.v1',
        points_to: `0x${digest.toUpperCase()}`,
      },
    ],
  });
  assert.equal(resolved.label, 'Not reviewed');
  const resolvedBare = acceptedState(paid, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_dispute.v1',
        signed_digest: `0x${digest}`,
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_dispute_resolution.v1',
        points_to: digest,
      },
    ],
  });
  assert.equal(resolvedBare.label, 'Not reviewed');
  const openNoDigest = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_dispute.v1',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assert.equal(openNoDigest.label, 'Flagged');

  const built = buildProofStrip(paid, { available: true, acceptance_rows: [] });
  const aliased = proofStrip(paid, { available: true, acceptance_rows: [] });
  assert.equal(built != null, true);
  assert.equal(aliased != null, true);
  assert.deepEqual(built, aliased);
  assert.equal(built.checkHref, '/check?id=chit-paid-1');
  assert.equal(checkHrefForReceipt(''), '/check?id=');
  assert.equal(checkHrefForReceipt(null), '/check?id=');
});

test('tx hash, log index, and shared-tx matching reject ambiguous siblings', () => {
  assert.equal(txHashFromPaymentRef(null), null);
  assert.equal(txHashFromPaymentRef(''), null);
  assert.equal(txHashFromPaymentRef(TX.toUpperCase()), TX);
  assert.equal(txHashFromPaymentRef(`base:${TX}`), TX);
  assert.equal(txHashFromPaymentRef(`eip155:8453:${TX}`), TX);
  assert.equal(txHashFromPaymentRef('base:not-a-hash'), null);
  assert.equal(txHashFromPaymentRef('stripe:abc'), null);

  const safeNullTx = callSafe(() => paymentTxOf(null));
  assert.strictEqual(safeNullTx.threw, false);
  assert.strictEqual(safeNullTx.value, null);
  assert.equal(paymentTxOf({ payment_ref: { tx_hash: TX.toUpperCase() } }), TX);
  assert.equal(paymentTxOf({ payment: { tx_hash: TX.slice(2) } }), TX);
  assert.equal(paymentTxOf({ payment: { ref: `base:${TX}` } }), TX);
  assert.equal(paymentTxOf({ payment: { ref: 'nope' } }), null);

  assert.equal(paymentLogIndexOf({ log_index: 0 }), 0);
  assert.equal(paymentLogIndexOf({ log_index: 42 }), 42);
  assert.equal(paymentLogIndexOf({ log_index: -1 }), null);
  assert.equal(paymentLogIndexOf({ log_index: 1.5 }), null);
  assert.equal(paymentLogIndexOf({ log_index: Number.NaN }), null);
  assert.equal(paymentLogIndexOf({ log_index: '0' }), 0);
  assert.equal(paymentLogIndexOf({ log_index: '42' }), 42);
  assert.equal(paymentLogIndexOf({ log_index: '01' }), null);
  assert.equal(paymentLogIndexOf({ log_index: ' 7 ' }), 7);
  assert.equal(paymentLogIndexOf({ log_index: '7a' }), null);
  assert.equal(paymentLogIndexOf({ log_index: null }), null);
  assert.equal(paymentLogIndexOf({}), null);
  assert.equal(paymentLogIndexOf({ payment_ref: { log_index: 3 } }), 3);
  assert.equal(paymentLogIndexOf({ payment: { log_index: '4' } }), 4);

  const solo = { task_id: 'solo', payment: { ref: `base:${TX}` } };
  const other = { task_id: 'other', payment: { ref: `base:${TX_B}` } };
  const twin = { task_id: 'twin', payment: { ref: `base:${TX}` } };
  assert.equal(hasSharedTxSiblings(solo, [solo]), false);
  assert.equal(hasSharedTxSiblings(solo, [solo, other]), false);
  assert.equal(hasSharedTxSiblings(solo, [solo, twin]), true);
  assert.equal(hasSharedTxSiblings(solo, null), false);
  assert.equal(hasSharedTxSiblings({ task_id: 'none' }, [solo, twin]), false);

  const rows = [
    { schema: 'chit402.buyer_acceptance.v1', outcome: 'accept', receipt_ref: '11'.repeat(32), payment_ref: { tx_hash: TX, log_index: 1 } },
    { schema: 'chit402.buyer_acceptance.v1', outcome: 'accept', receipt_ref: '22'.repeat(32), payment_ref: { tx_hash: TX, log_index: 2 } },
    { schema: 'chit402.buyer_acceptance.v1', outcome: 'accept', payment_ref: { tx_hash: TX_B, log_index: 0 } },
  ];
  const byRef = acceptanceRowsForReceipt(rows, { receipt_ref: `0x${'11'.repeat(32)}`, payment: { ref: `base:${TX}` } }, [solo, twin]);
  assert.equal(Array.isArray(byRef), true);
  assert.equal(byRef.length, 1);
  assert.equal(byRef[0].receipt_ref, '11'.repeat(32));

  const byLog = acceptanceRowsForReceipt(rows, { payment: { ref: `base:${TX}`, log_index: 2 } }, [solo, twin]);
  assert.equal(byLog.length, 1);
  assert.equal(byLog[0].receipt_ref, '22'.repeat(32));

  const sharedNoLog = acceptanceRowsForReceipt(rows, { payment: { ref: `base:${TX}` } }, [solo, twin]);
  assert.equal(sharedNoLog.length, 0);

  const uniqueTx = acceptanceRowsForReceipt(rows, { payment: { ref: `base:${TX_B}` } }, [other]);
  assert.equal(uniqueTx.length, 1);
  assert.equal(uniqueTx[0] != null, true);
  assert.equal(uniqueTx[0].payment_ref != null, true);
  assert.equal(uniqueTx[0].payment_ref.tx_hash, TX_B);

  const twoRefsSameTx = acceptanceRowsForReceipt(
    [
      { receipt_ref: '11'.repeat(32), payment_ref: { tx_hash: TX } },
      { receipt_ref: '22'.repeat(32), payment_ref: { tx_hash: TX } },
    ],
    { payment: { ref: `base:${TX}` } },
    [solo],
  );
  assert.equal(twoRefsSameTx.length, 0);

  assert.deepEqual(acceptanceRowsForReceipt(null, solo, [solo]), []);
  assert.deepEqual(acceptanceRowsForReceipt([null, 'x'], solo, [solo]), []);
});

test('approve and flag requests use session headers and degrade on 404 or 503', async () => {
  const readReq = acceptanceReadRequest('https://api.example.test/v1', { agentId: 7, session: SESSION });
  assert.equal(readReq != null, true);
  assert.equal(readReq.url, 'https://api.example.test/v1/agents/7/book/acceptance');
  assert.equal(readReq.headers['X-XFuel-Session'], SESSION);
  assert.equal(readReq.url.includes(SESSION), false);

  const writeReq = acceptanceWriteRequest('https://api.example.test/v1/', {
    agentId: 7,
    session: SESSION,
    kind: 'flag',
    body: { reason: 'output_missing' },
  });
  assert.equal(writeReq != null, true);
  assert.equal(writeReq.url, 'https://api.example.test/v1/agents/7/book/acceptance/dispute');
  assert.equal(writeReq.method, 'POST');
  assert.equal(writeReq.body.session, SESSION);
  assert.equal(writeReq.url.includes(SESSION), false);

  const approveReq = acceptanceWriteRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  });
  assert.equal(approveReq.url, 'https://api.example.test/v1/agents/7/book/acceptance');

  const seen = [];
  const ok = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async (url, init) => {
    seen.push({ url, init });
    return jsonResponse(200, { ok: true, row: { outcome: 'accept' } });
  });
  assert.equal(ok != null, true);
  assert.equal(ok.ok, true);
  assert.equal(seen[0].init.headers['X-XFuel-Session'], SESSION);
  assert.equal(seen[0].url.includes(SESSION), false);

  for (const status of [404, 503]) {
    const off = await saveAcceptanceReview('https://api.example.test/v1', {
      agentId: 7,
      session: SESSION,
      kind: 'approve',
      body: { outcome: 'accept' },
    }, async () => jsonResponse(status, { error: 'not_found' }));
    assert.equal(off.ok, false);
    assert.equal(off.unavailable, true);
    assert.equal(off.message, REVIEW_UNAVAILABLE);

    const view = await fetchAcceptanceView('https://api.example.test/v1', {
      agentId: 7,
      session: SESSION,
    }, async () => jsonResponse(status, { error: 'not_found' }));
    assert.equal(view.ok, false);
    assert.equal(view.unavailable, true);
    assert.equal(view.message, REVIEW_UNAVAILABLE);
  }

  const failed = await fetchAcceptanceView('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
  }, async () => jsonResponse(500, { error: 'internal' }));
  assert.equal(failed.ok, false);
  assert.equal(failed.unavailable, false);
  assert.equal(failed.message, REVIEW_LOAD_FAILED);
});

test('acceptance read and write cover auth, conflict, network, and malformed bodies', async () => {
  assert.equal(flagOffStatus(404), true);
  assert.equal(flagOffStatus(503), true);
  assert.equal(flagOffStatus(500), false);
  assert.equal(flagOffStatus(200), false);
  assert.equal(reviewErrorMessage(404), REVIEW_UNAVAILABLE);
  assert.equal(reviewErrorMessage(401), 'Open your book with the book key, then try again.');
  assert.equal(reviewErrorMessage(403), 'Open your book with the book key, then try again.');
  assert.equal(reviewErrorMessage(409), REVIEW_SAVE_FAILED);
  assert.equal(reviewErrorMessage(500), REVIEW_SAVE_FAILED);
  assert.equal(reviewErrorMessage(500, REVIEW_LOAD_FAILED), REVIEW_LOAD_FAILED);
  assert.equal(packErrorMessage(404), PACK_UNAVAILABLE);
  assert.equal(packErrorMessage(401), 'Open your book with the book key, then try again.');
  assert.equal(packErrorMessage(500), PACK_UNAVAILABLE);

  const loaded = await fetchAcceptances('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
  }, async (url, init) => {
    assert.equal(url.includes(SESSION), false);
    assert.equal(init.headers['X-XFuel-Session'], SESSION);
    return jsonResponse(200, {
      acceptance_summary: { accepted: 1 },
      acceptance_rows: [{ schema: 'chit402.buyer_acceptance.v1' }],
      finalized_block: { number: 9 },
    });
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.data != null, true);
  assert.equal(loaded.data.available, true);
  assert.equal(Array.isArray(loaded.data.acceptance_rows), true);
  assert.equal(loaded.data.acceptance_rows.length, 1);
  assert.equal(loaded.data.finalized_block != null, true);
  assert.equal(loaded.data.finalized_block.number, 9);

  const missingFields = await fetchAcceptanceView('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
  }, async () => jsonResponse(200, { ok: true }));
  assert.equal(missingFields.ok, true);
  assert.equal(missingFields.data.acceptance_summary, null);
  assert.deepEqual(missingFields.data.acceptance_rows, []);
  assert.equal(missingFields.data.finalized_block, null);

  for (const status of [401, 403]) {
    const denied = await fetchAcceptanceView('https://api.example.test/v1', {
      agentId: 7,
      session: SESSION,
    }, async () => jsonResponse(status, { error: 'forbidden' }));
    assert.equal(denied.ok, false);
    assert.equal(denied.unavailable, false);
    assert.equal(denied.message, 'Open your book with the book key, then try again.');
  }

  const badJson = await fetchAcceptanceView('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
  }, async () => jsonResponse(200, null, true));
  assert.equal(badJson.ok, false);
  assert.equal(badJson.message, REVIEW_LOAD_FAILED);

  const notObject = await fetchAcceptanceView('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
  }, async () => jsonResponse(200, ['nope']));
  assert.equal(notObject.ok, false);
  assert.equal(notObject.message, REVIEW_LOAD_FAILED);

  const network = await fetchAcceptanceView('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
  }, async () => {
    throw new Error('offline');
  });
  assert.equal(network.ok, false);
  assert.equal(network.status, 0);
  assert.equal(network.message, REVIEW_LOAD_FAILED);

  const saveDenied = await submitAcceptance('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'flag',
    body: { reason: 'wrong_model' },
  }, async () => jsonResponse(401, { error: 'unauthorized' }));
  assert.equal(saveDenied.ok, false);
  assert.equal(saveDenied.message, 'Open your book with the book key, then try again.');

  const immutable = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => jsonResponse(409, { error: 'acceptance_immutable' }));
  assert.equal(immutable.ok, false);
  assert.equal(immutable.message, REVIEW_IMMUTABLE);
  assert.equal(immutable.message, 'This receipt already has a final review recorded.');

  const other409 = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => jsonResponse(409, { error: 'other' }));
  assert.equal(other409.ok, false);
  assert.equal(other409.message, REVIEW_SAVE_FAILED);

  const save500 = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => jsonResponse(500, { error: 'internal' }));
  assert.equal(save500.ok, false);
  assert.equal(save500.message, REVIEW_SAVE_FAILED);

  const saveBad = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => jsonResponse(200, { ok: false }));
  assert.equal(saveBad.ok, false);
  assert.equal(saveBad.message, REVIEW_SAVE_FAILED);

  const saveNet = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => {
    throw new Error('offline');
  });
  assert.equal(saveNet.ok, false);
  assert.equal(saveNet.status, 0);
  assert.equal(saveNet.message, REVIEW_SAVE_FAILED);

  const saveMalformed = await saveAcceptanceReview('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => jsonResponse(200, null, true));
  assert.equal(saveMalformed.ok, false);
  assert.equal(saveMalformed.message, REVIEW_SAVE_FAILED);
});

test('dispute pack fetch validates JSON, sanitizes the filename, and degrades on 404 or 503', async () => {
  assert.equal(sanitizeReceiptId('chit id/with space'), 'chit-id-with-space');
  assert.equal(sanitizeReceiptId('../etc/passwd'), 'etc-passwd');
  assert.equal(sanitizeReceiptId('a/b\\c'), 'a-b-c');
  assert.equal(sanitizeReceiptId(''), 'receipt');
  assert.equal(sanitizeReceiptId(null), 'receipt');
  assert.equal(sanitizeReceiptId(undefined), 'receipt');
  assert.equal(sanitizeReceiptId({ id: 'x' }), 'receipt');
  assert.equal(sanitizeReceiptId('ok\u0000id'), 'ok-id');
  assert.equal(sanitizeReceiptId(`chit-${'a'.repeat(120)}`).length, 80);
  assert.equal(sanitizeReceiptId(12), '12');
  assert.equal(disputePackFilename('chit-abc'), 'chit402-dispute-pack-chit-abc.json');
  assert.equal(sanitizeDisputePackFilename('../etc/passwd'), 'chit402-dispute-pack-etc-passwd.json');
  assert.equal(disputePackFilename('../etc/passwd'), 'chit402-dispute-pack-etc-passwd.json');

  const req = disputePackRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  });
  assert.equal(req != null, true);
  assert.equal(req.url, 'https://api.example.test/v1/agents/7/book/acceptance/packet?receipt_id=chit-abc');
  assert.equal(req.headers['X-XFuel-Session'], SESSION);
  assert.equal(req.url.includes(SESSION), false);

  const packet = {
    schema: 'chit402.acceptance_evidence_packet.v1',
    receipt_jws: 'aaa.bbb.ccc',
    issuer_jws: 'ddd.eee.fff',
    derived_state: 'unaccepted',
    payment_ref: { chain_id: 8453, tx_hash: TX, log_index: 0 },
  };
  const valid = validateDisputePack(packet);
  assert.equal(valid.ok, true);
  assert.equal(valid.packet != null, true);
  assert.equal(validateDisputePack({ schema: 'nope' }).ok, false);
  assert.equal(validateDisputePack(null).ok, false);
  assert.equal(validateDisputePack({ schema: packet.schema, receipt_jws: '', issuer_jws: 'x' }).ok, false);
  assert.equal(validateDisputePack({ schema: packet.schema, receipt_jws: 'x', issuer_jws: '' }).ok, false);
  assert.equal(receiptJwsFromPacket(packet), 'aaa.bbb.ccc');
  assert.equal(receiptJwsFromPacket({}), null);
  assert.equal(receiptJwsFromPacket(null), null);

  const pay = paymentRefFromPacket(packet);
  assert.equal(pay != null, true);
  assert.equal(pay.tx_hash, TX);
  assert.equal(pay.log_index, 0);
  assert.equal(pay.chain_id, 8453);
  const payFromString = paymentRefFromPacket({ payment_ref: { tx_hash: TX, log_index: '2' } });
  assert.equal(payFromString != null, true);
  assert.equal(payFromString.log_index, 2);
  assert.equal(paymentRefFromPacket({ payment_ref: { tx_hash: TX, log_index: '01' } }), null);
  assert.equal(paymentRefFromPacket({ payment_ref: { tx_hash: 'nope', log_index: 1 } }), null);
  assert.equal(paymentRefFromPacket({ payment_ref: { tx_hash: TX, log_index: 1, chain_id: 0 } }), null);
  assert.equal(paymentRefFromPacket({}), null);

  const downloaded = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async (url, init) => {
    assert.equal(url.includes(SESSION), false);
    assert.equal(init.headers['X-XFuel-Session'], SESSION);
    return jsonResponse(200, packet);
  });
  assert.equal(downloaded.ok, true);
  assert.equal(downloaded.filename, 'chit402-dispute-pack-chit-abc.json');
  assert.equal(downloaded.packet != null, true);

  const alias = await fetchDisputePacket('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(200, packet));
  assert.equal(alias.ok, true);

  for (const status of [404, 503]) {
    const off = await fetchDisputePack('https://api.example.test/v1', {
      agentId: 7,
      session: SESSION,
      receiptId: 'chit-abc',
    }, async () => jsonResponse(status, { error: 'not_found' }));
    assert.equal(off.ok, false);
    assert.equal(off.unavailable, true);
    assert.equal(off.message, PACK_UNAVAILABLE);
  }

  const denied = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(401, { error: 'unauthorized' }));
  assert.equal(denied.ok, false);
  assert.equal(denied.message, 'Open your book with the book key, then try again.');

  const pack500 = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(500, { error: 'internal' }));
  assert.equal(pack500.ok, false);
  assert.equal(pack500.message, PACK_UNAVAILABLE);

  const packNet = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => {
    throw new Error('offline');
  });
  assert.equal(packNet.ok, false);
  assert.equal(packNet.status, 0);

  const bad = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(200, { schema: 'nope' }));
  assert.equal(bad.ok, false);
  assert.equal(bad.message, PACK_UNAVAILABLE);

  const badJson = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(200, null, true));
  assert.equal(badJson.ok, false);
});

test('typed data, nonce, digest, flag pointer, and download helpers stay exact', async () => {
  const nonce = randomNonceHex();
  assert.equal(isNonceHex(nonce), true);
  assert.equal(nonce.length, 64);
  assert.equal(isNonceHex('zz'), false);
  assert.equal(isNonceHex(null), false);
  assert.equal(isNonceHex('AB'.repeat(32)), false);

  const emptyHash = await sha256HexUtf8('');
  assert.equal(emptyHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  const abcHash = await sha256HexUtf8('abc');
  assert.equal(abcHash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(await sha256HexUtf8(null), emptyHash);

  const paymentRef = { chain_id: 8453, tx_hash: TX, log_index: 1 };
  const typed = acceptanceTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef,
    receivedDigest: '22'.repeat(32),
    windowS: null,
    signedAt: 1700000000,
    rowNonce: nonce,
  });
  assert.equal(typed != null, true);
  assert.equal(typed.domain.name, 'Chit402 Acceptance');
  assert.equal(typed.domain.version, '1');
  assert.equal(typed.domain.chainId, 8453);
  assert.equal(typed.primaryType, 'BuyerAcceptance');
  assert.equal(typed.message.schema, 'chit402.buyer_acceptance.v1');
  assert.equal(typed.message.receipt_ref, `0x${'11'.repeat(32)}`);
  assert.equal(typed.message.window_s, 0);
  assert.equal(typed.message.outcome, 'accept');
  assert.equal(typed.types.BuyerAcceptance.length, 10);

  const dispute = disputeTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef,
    pointsTo: '33'.repeat(32),
    reason: 'output_missing',
    evidenceDigest: null,
    rowNonce: nonce,
  });
  assert.equal(dispute.domain.name, 'Chit402 Dispute');
  assert.equal(dispute.primaryType, 'BuyerDispute');
  assert.equal(dispute.message.evidence_digest, `0x${'00'.repeat(32)}`);
  assert.equal(dispute.message.reason, 'output_missing');
  const disputeNoted = disputeTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef,
    pointsTo: '33'.repeat(32),
    reason: 'wrong_model',
    evidenceDigest: '44'.repeat(32),
    rowNonce: nonce,
  });
  assert.equal(disputeNoted.message.evidence_digest, `0x${'44'.repeat(32)}`);

  const approved = approveBody({
    receiptRef: '11'.repeat(32),
    receiptJws: 'jws',
    paymentRef,
    receivedDigest: '22'.repeat(32),
    windowS: 60,
    signedAt: 1,
    rowNonce: nonce,
    buyerSig: '0xsig',
  });
  assert.equal(approved.outcome, 'accept');
  assert.equal(approved.receipt_jws, 'jws');
  assert.equal(approved.buyer_sig, '0xsig');

  const flagged = flagBody({
    receiptRef: '11'.repeat(32),
    receiptJws: 'jws',
    paymentRef,
    pointsTo: '33'.repeat(32),
    reason: 'double_charge',
    evidenceDigest: '44'.repeat(32),
    rowNonce: nonce,
    buyerSig: '0xsig',
  });
  assert.equal(flagged.reason, 'double_charge');
  assert.equal(flagged.points_to, '33'.repeat(32));

  const receiptA = { task_id: 'a', receipt_ref: '11'.repeat(32), payment: { ref: `base:${TX}` } };
  const receiptB = { task_id: 'b', receipt_ref: '22'.repeat(32), payment: { ref: `base:${TX}` } };
  const view = {
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '11'.repeat(32),
        row_digest: 'aa'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '22'.repeat(32),
        row_digest: 'bb'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 2 },
      },
    ],
  };
  assert.equal(pointsToForFlag(receiptA, view, '11'.repeat(32), [receiptA, receiptB]), 'aa'.repeat(32));
  assert.equal(pointsToForFlag({ task_id: 'a', payment: { ref: `base:${TX}` } }, view, 'fallback', [receiptA, receiptB]), 'fallback');
  assert.equal(pointsToForFlag(receiptA, null, 'fallback', [receiptA]), 'fallback');

  const clicks = [];
  const revoked = [];
  const attached = [];
  const removed = [];
  const delays = [];
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalDocument = globalThis.document;
  const originalTimeout = globalThis.setTimeout;
  URL.createObjectURL = () => 'blob:phase2';
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  globalThis.setTimeout = (fn, delay) => {
    delays.push(delay);
    fn();
    return 0;
  };
  globalThis.document = {
    body: {
      appendChild(node) { attached.push(node); return node; },
      removeChild(node) { removed.push(node); return node; },
    },
    createElement() {
      return {
        href: '',
        download: '',
        click() { clicks.push(this.download); },
      };
    },
  };
  try {
    downloadJsonFile({ ok: true }, 'chit402-dispute-pack-chit-abc.json');
    assert.deepEqual(clicks, ['chit402-dispute-pack-chit-abc.json']);
    assert.equal(attached.length, 1);
    assert.equal(removed.length, 1);
    assert.equal(attached[0], removed[0]);
    assert.deepEqual(delays, [1000]);
    assert.deepEqual(revoked, ['blob:phase2']);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    globalThis.document = originalDocument;
    globalThis.setTimeout = originalTimeout;
  }
});

test('linked refunds map a charge to its refund row and back', () => {
  const charge = {
    task_id: 'charge-1',
    refund_status: 'owed',
    linked_refund_id: 'refund-1',
    payment: { ref: 'base:1', amount: '2000' },
  };
  const refund = {
    task_id: 'refund-1',
    act: 'refund',
    parent_ref: 'charge-1',
    evidence: 'refund_owed',
    payment: { ref: 'base:2', amount: '2000' },
  };
  const rows = [charge, refund];
  const fromCharge = linkedRefundInfo(charge, rows);
  assert.equal(fromCharge != null, true);
  assert.equal(fromCharge.kind, 'charge');
  assert.equal(fromCharge.refundId, 'refund-1');
  assert.equal(fromCharge.label, 'This charge has a linked refund');
  const fromRefund = linkedRefundInfo(refund, rows);
  assert.equal(fromRefund != null, true);
  assert.equal(fromRefund.kind, 'refund');
  assert.equal(fromRefund.originalId, 'charge-1');
  assert.equal(fromRefund.label, 'Linked to the original charge');
  assert.equal(linkedRefundInfo({ task_id: 'plain', payment: { ref: 'x' } }, rows).kind, 'none');
  const safeNullLink = callSafe(() => linkedRefundInfo(null, rows));
  assert.strictEqual(safeNullLink.threw, false);
  assert.equal(safeNullLink.value != null, true);
  assert.strictEqual(safeNullLink.value.kind, 'none');
  const missingRows = linkedRefundInfo(charge, null);
  assert.equal(missingRows != null, true);
  assert.equal(missingRows.refundId, 'refund-1');
  const hintOnly = linkedRefundInfo({ task_id: 'charge-hint', linked_refund_id: 'missing-refund' }, []);
  assert.equal(hintOnly != null, true);
  assert.equal(hintOnly.kind, 'charge');
  assert.equal(hintOnly.refundId, 'missing-refund');

  const liveCharge = {
    task_id: 'live-charge',
    refund_status: 'owed',
    refund: { refund_status: 'owed', amount: '2000', payment_ref: 'base:1' },
    payment: { ref: 'base:1', amount: '2000' },
  };
  const liveRefund = {
    task_id: 'live-refund',
    act: 'refund',
    parent_ref: 'live-charge',
    evidence: 'refund_owed',
    refund_status: 'owed',
    payment: { ref: 'base:2', amount: '2000' },
  };
  const liveRows = [liveCharge, liveRefund];
  assert.equal(linkedRefundInfo(liveCharge, liveRows).refundId, 'live-refund');
  assert.equal(linkedRefundInfo(liveRefund, liveRows).originalId, 'live-charge');

  const delegated = {
    task_id: 'child-hop',
    parent_ref: 'live-charge',
    evidence: 'collected',
    collected: true,
    payment: { ref: 'base:3', amount: '100' },
  };
  const refundDelegated = callSafe(() => isRefundRecord(delegated));
  assert.strictEqual(refundDelegated.threw, false);
  assert.strictEqual(refundDelegated.value, false);
  const refundNull = callSafe(() => isRefundRecord(null));
  assert.strictEqual(refundNull.threw, false);
  assert.strictEqual(refundNull.value, false);
  assert.equal(isRefundRow(delegated), false);
  assert.equal(isRefundRecord(liveRefund), true);
  assert.equal(isRefundRecord({ evidence: 'refund_owed' }), true);
  assert.equal(isRefundRecord({ event: 'refund_owed' }), true);
  assert.equal(isRefundRecord({ refund_status: 'owed' }), false);
  assert.equal(linkedRefundInfo(delegated, [liveCharge, delegated]).kind, 'none');
  assert.equal(linkedRefundInfo(liveCharge, [liveCharge, delegated]).kind, 'charge');
  assert.equal(linkedRefundInfo(liveCharge, [liveCharge, delegated]).refundId, null);

  const byRefundOf = linkedRefundInfo(
    { task_id: 'r2', act: 'refund', refund_of: 'c2' },
    [{ task_id: 'c2' }, { task_id: 'r2', act: 'refund', refund_of: 'c2' }],
  );
  assert.equal(byRefundOf.originalId, 'c2');
  const orphan = linkedRefundInfo({ task_id: 'r3', event: 'refund_owed' }, []);
  assert.equal(orphan.kind, 'refund');
  assert.equal(orphan.label, 'Refund record');
  const hinted = linkedRefundInfo(
    { task_id: 'c4', refund_task_id: 'r4' },
    [{ task_id: 'c4', refund_task_id: 'r4' }, { task_id: 'r4', act: 'refund' }],
  );
  assert.equal(hinted.refundId, 'r4');
});

function callSafe(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (error) {
    return { threw: true, error };
  }
}

function assertFailedResult(res, { unavailable, status, message }) {
  assert.equal(res != null, true);
  assert.equal(typeof res, 'object');
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.unavailable, unavailable);
  assert.strictEqual(res.status, status);
  assert.strictEqual(res.message, message);
}

function assertProof(state, key, label) {
  assert.equal(state != null, true);
  assert.equal(typeof state, 'object');
  assert.strictEqual(state.key, key);
  assert.strictEqual(state.label, label);
}

test('error returns pin ok, unavailable, status, and message on every failure path', async () => {
  const bookKey = 'Open your book with the book key, then try again.';
  const readParams = { agentId: 7, session: SESSION };
  const writeParams = { agentId: 7, session: SESSION, kind: 'approve', body: { outcome: 'accept' } };
  const packParams = { agentId: 7, session: SESSION, receiptId: 'chit-abc' };

  assertFailedResult(await fetchAcceptances('https://api.example.test/v1', readParams, async () => {
    throw new Error('offline');
  }), { unavailable: false, status: 0, message: REVIEW_LOAD_FAILED });

  for (const status of [404, 503]) {
    assertFailedResult(await fetchAcceptances('https://api.example.test/v1', readParams, async () => jsonResponse(status, { error: 'off' })), {
      unavailable: true,
      status,
      message: REVIEW_UNAVAILABLE,
    });
  }

  for (const status of [401, 403]) {
    assertFailedResult(await fetchAcceptances('https://api.example.test/v1', readParams, async () => jsonResponse(status, { error: 'denied' })), {
      unavailable: false,
      status,
      message: bookKey,
    });
  }

  assertFailedResult(await fetchAcceptances('https://api.example.test/v1', readParams, async () => jsonResponse(500, { error: 'internal' })), {
    unavailable: false,
    status: 500,
    message: REVIEW_LOAD_FAILED,
  });
  assertFailedResult(await fetchAcceptances('https://api.example.test/v1', readParams, async () => jsonResponse(200, ['nope'])), {
    unavailable: false,
    status: 200,
    message: REVIEW_LOAD_FAILED,
  });
  assertFailedResult(await fetchAcceptances('https://api.example.test/v1', readParams, async () => jsonResponse(200, null, true)), {
    unavailable: false,
    status: 200,
    message: REVIEW_LOAD_FAILED,
  });

  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => {
    throw new Error('offline');
  }), { unavailable: false, status: 0, message: REVIEW_SAVE_FAILED });

  for (const status of [404, 503]) {
    assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(status, { error: 'off' })), {
      unavailable: true,
      status,
      message: REVIEW_UNAVAILABLE,
    });
  }

  for (const status of [401, 403]) {
    assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(status, { error: 'denied' })), {
      unavailable: false,
      status,
      message: bookKey,
    });
  }

  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(409, { error: 'acceptance_immutable' })), {
    unavailable: false,
    status: 409,
    message: REVIEW_IMMUTABLE,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(409, { error: 'other' })), {
    unavailable: false,
    status: 409,
    message: REVIEW_SAVE_FAILED,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(409, ['nope'])), {
    unavailable: false,
    status: 409,
    message: REVIEW_SAVE_FAILED,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(409, null, true)), {
    unavailable: false,
    status: 409,
    message: REVIEW_SAVE_FAILED,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(500, { error: 'internal' })), {
    unavailable: false,
    status: 500,
    message: REVIEW_SAVE_FAILED,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(200, { ok: false })), {
    unavailable: false,
    status: 200,
    message: REVIEW_SAVE_FAILED,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(200, ['nope'])), {
    unavailable: false,
    status: 200,
    message: REVIEW_SAVE_FAILED,
  });
  assertFailedResult(await submitAcceptance('https://api.example.test/v1', writeParams, async () => jsonResponse(200, null, true)), {
    unavailable: false,
    status: 200,
    message: REVIEW_SAVE_FAILED,
  });

  assertFailedResult(await fetchDisputePacket('https://api.example.test/v1', packParams, async () => {
    throw new Error('offline');
  }), { unavailable: false, status: 0, message: PACK_UNAVAILABLE });

  for (const status of [404, 503]) {
    assertFailedResult(await fetchDisputePacket('https://api.example.test/v1', packParams, async () => jsonResponse(status, { error: 'off' })), {
      unavailable: true,
      status,
      message: PACK_UNAVAILABLE,
    });
  }

  for (const status of [401, 403]) {
    assertFailedResult(await fetchDisputePacket('https://api.example.test/v1', packParams, async () => jsonResponse(status, { error: 'denied' })), {
      unavailable: false,
      status,
      message: bookKey,
    });
  }

  assertFailedResult(await fetchDisputePacket('https://api.example.test/v1', packParams, async () => jsonResponse(500, { error: 'internal' })), {
    unavailable: false,
    status: 500,
    message: PACK_UNAVAILABLE,
  });
  assertFailedResult(await fetchDisputePacket('https://api.example.test/v1', packParams, async () => jsonResponse(200, { schema: 'nope' })), {
    unavailable: false,
    status: 200,
    message: PACK_UNAVAILABLE,
  });
  assertFailedResult(await fetchDisputePacket('https://api.example.test/v1', packParams, async () => jsonResponse(200, null, true)), {
    unavailable: false,
    status: 200,
    message: PACK_UNAVAILABLE,
  });

  assert.strictEqual(packErrorMessage(403), bookKey);
  assert.strictEqual(packErrorMessage(401), bookKey);
  assert.strictEqual(reviewErrorMessage(403), bookKey);
  assert.strictEqual(flagOffStatus(404), true);
  assert.strictEqual(flagOffStatus(503), true);
  assert.strictEqual(flagOffStatus(403), false);
});

test('chain id defaults, preserves 1, and rejects 0, negative, and fractional values', () => {
  const base = { tx_hash: TX, log_index: 1 };
  const omitted = paymentRefFromPacket({ payment_ref: { ...base } });
  assert.equal(omitted != null, true);
  assert.strictEqual(omitted.chain_id, 8453);
  const fromNull = paymentRefFromPacket({ payment_ref: { ...base, chain_id: null } });
  assert.equal(fromNull != null, true);
  assert.strictEqual(fromNull.chain_id, 8453);
  const fromUndefined = paymentRefFromPacket({ payment_ref: { ...base, chain_id: undefined } });
  assert.equal(fromUndefined != null, true);
  assert.strictEqual(fromUndefined.chain_id, 8453);
  const fromOne = paymentRefFromPacket({ payment_ref: { ...base, chain_id: 1 } });
  assert.equal(fromOne != null, true);
  assert.strictEqual(fromOne.chain_id, 1);
  assert.strictEqual(paymentRefFromPacket({ payment_ref: { ...base, chain_id: 0 } }), null);
  assert.strictEqual(paymentRefFromPacket({ payment_ref: { ...base, chain_id: -1 } }), null);
  assert.strictEqual(paymentRefFromPacket({ payment_ref: { ...base, chain_id: 1.5 } }), null);

  const paymentRef = { chain_id: 8453, tx_hash: TX, log_index: 1 };
  const typed = acceptanceTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef,
    receivedDigest: '22'.repeat(32),
    windowS: 0,
    signedAt: 1,
    rowNonce: 'aa'.repeat(32),
  });
  assert.equal(typed != null, true);
  assert.equal(typed.domain != null, true);
  assert.equal(typed.message != null, true);
  assert.strictEqual(typed.domain.chainId, 8453);
  assert.strictEqual(typed.message.chain_id, 8453);

  const dispute = disputeTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef,
    pointsTo: '33'.repeat(32),
    reason: 'output_missing',
    evidenceDigest: null,
    rowNonce: 'aa'.repeat(32),
  });
  assert.equal(dispute != null, true);
  assert.equal(dispute.domain != null, true);
  assert.equal(dispute.message != null, true);
  assert.strictEqual(dispute.domain.chainId, 8453);
  assert.strictEqual(dispute.message.chain_id, 8453);
});

test('evaluation matching, reversed reviews, and shared-tx boundaries stay exact', () => {
  const paid = paidRow({ payment: { ref: `base:${TX}`, log_index: 1 } });
  const digestHit = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      row_digest: 'aa'.repeat(32),
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
    acceptance_summary: {
      evaluations: [{
        state: 'accepted',
        counted_row_digests: [`0x${'aa'.repeat(32)}`],
        payment: { tx_hash: TX_B, log_index: 9 },
      }],
    },
  });
  assertProof(digestHit, 'approved', 'Approved');

  const digestMiss = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'dispute',
      row_digest: 'aa'.repeat(32),
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
    acceptance_summary: {
      evaluations: [{
        state: 'accepted',
        counted_row_digests: ['bb'.repeat(32)],
        payment: { tx_hash: TX, log_index: 1 },
      }],
    },
  });
  assertProof(digestMiss, 'approved', 'Approved');

  const oneEval = acceptedState({ task_id: 'solo', payment: { ref: `base:${TX}` } }, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX } }],
    },
  });
  assertProof(oneEval, 'approved', 'Approved');

  const twoEvals = acceptedState({ task_id: 'solo', payment: { ref: `base:${TX}` } }, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [
        { state: 'accepted', payment: { tx_hash: TX } },
        { state: 'disputed', payment: { tx_hash: TX } },
      ],
    },
  });
  assertProof(twoEvals, 'pending', 'Not reviewed');

  const logMatch = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX, log_index: 1 } }],
    },
  });
  assertProof(logMatch, 'approved', 'Approved');

  const logMismatch = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX, log_index: 2 } }],
    },
  });
  assertProof(logMismatch, 'pending', 'Not reviewed');

  const sharedA = { task_id: 'shared-a', payment: { ref: `base:${TX}` } };
  const sharedB = { task_id: 'shared-b', payment: { ref: `base:${TX}` } };
  const sharedBlocked = acceptedState(sharedA, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX } }],
    },
  }, [sharedA, sharedB]);
  assertProof(sharedBlocked, 'pending', 'Not reviewed');

  const missingTx = acceptedState({ task_id: 'no-tx' }, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX, log_index: 1 } }],
    },
  });
  assertProof(missingTx, 'pending', 'Not reviewed');

  const mismatchedTx = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX_B, log_index: 1 } }],
    },
  });
  assertProof(mismatchedTx, 'pending', 'Not reviewed');

  const mismatchedAcceptance = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: TX_B, log_index: 1 },
    }],
  });
  assertProof(mismatchedAcceptance, 'pending', 'Not reviewed');

  const reversedState = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'reversed', reversed: false, payment: { tx_hash: TX, log_index: 1 } }],
    },
  });
  assertProof(reversedState, 'reversed', 'Reversed');

  const reversedFlag = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', reversed: true, payment: { tx_hash: TX, log_index: 1 } }],
    },
  });
  assertProof(reversedFlag, 'reversed', 'Reversed');

  const shortfall = acceptedState(paid, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        row_digest: 'aa'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_reversal_shortfall.v1',
        points_to: 'aa'.repeat(32),
      },
    ],
  });
  assertProof(shortfall, 'reversed', 'Reversed');

  const otherSchema = acceptedState(paid, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        row_digest: 'aa'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.other_schema.v1',
        points_to: 'aa'.repeat(32),
      },
    ],
  });
  assertProof(otherSchema, 'approved', 'Approved');

  const digest = '11'.repeat(32);
  const resolvedWithJunk = acceptedState(paid, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_dispute.v1',
        row_digest: digest,
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      null,
      'skip',
      {
        schema: 'chit402.buyer_dispute_resolution.v1',
        points_to: digest,
      },
    ],
  });
  assertProof(resolvedWithJunk, 'pending', 'Not reviewed');

  const disputeOutcome = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'dispute',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assertProof(disputeOutcome, 'pending', 'Not reviewed');

  const acceptOutcome = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assertProof(acceptOutcome, 'approved', 'Approved');
});

test('refund linking covers direct ids, reverse hints, live payment refs, and misses', () => {
  const charge = {
    task_id: 'charge-direct',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}`, amount: '2000' },
  };
  const refundDirect = {
    task_id: 'refund-direct',
    act: 'refund',
    refund_of: 'charge-direct',
    evidence: 'refund_owed',
    payment: { ref: 'base:refund-direct', amount: '0' },
  };
  const direct = linkedRefundInfo(refundDirect, [charge, refundDirect]);
  assert.equal(direct != null, true);
  assert.strictEqual(direct.kind, 'refund');
  assert.strictEqual(direct.originalId, 'charge-direct');
  assert.strictEqual(direct.refundId, 'refund-direct');
  assert.strictEqual(direct.label, 'Linked to the original charge');

  const refundReverse = {
    task_id: 'refund-reverse',
    event: 'refund_owed',
    payment: { ref: 'base:refund-reverse', amount: '0' },
  };
  const chargeReverse = {
    task_id: 'charge-reverse',
    linked_refund_id: 'refund-reverse',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX_B}`, amount: '2000' },
  };
  const reverse = linkedRefundInfo(refundReverse, [chargeReverse, refundReverse]);
  assert.equal(reverse != null, true);
  assert.strictEqual(reverse.originalId, 'charge-reverse');
  assert.strictEqual(reverse.label, 'Linked to the original charge');

  const liveCharge = {
    task_id: 'live-original',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}`, amount: '2000' },
  };
  const liveRefund = {
    task_id: 'live-refund-row',
    evidence: 'refund_owed',
    collected: false,
    refund: { refund_status: 'owed', payment_ref: `base:${TX}` },
    payment: { ref: 'base:live-refund-row', amount: '0' },
  };
  const live = linkedRefundInfo(liveRefund, [liveCharge, liveRefund]);
  assert.equal(live != null, true);
  assert.strictEqual(live.kind, 'refund');
  assert.strictEqual(live.originalId, 'live-original');
  assert.strictEqual(live.label, 'Linked to the original charge');

  const liveTxRefund = {
    task_id: 'live-refund-tx',
    evidence: 'refund_owed',
    refund: { tx_hash: TX },
    payment: { ref: 'base:other-refund', amount: '0' },
  };
  const liveTxHash = linkedRefundInfo(liveTxRefund, [liveCharge, liveTxRefund]);
  assert.equal(liveTxHash != null, true);
  assert.strictEqual(liveTxHash.originalId, 'live-original');

  const unmatched = linkedRefundInfo({
    task_id: 'orphan-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${TX_B}` },
    payment: { ref: 'base:orphan', amount: '0' },
  }, [liveCharge]);
  assert.equal(unmatched != null, true);
  assert.strictEqual(unmatched.originalId, null);
  assert.strictEqual(unmatched.label, 'Refund record');

  const ambiguousChargeA = { task_id: 'amb-a', collected: true, evidence: 'collected', payment: { ref: `base:${TX}` } };
  const ambiguousChargeB = { task_id: 'amb-b', collected: true, evidence: 'collected', payment: { ref: `base:${TX}` } };
  const ambiguousCall = callSafe(() => linkedRefundInfo(liveRefund, [ambiguousChargeA, ambiguousChargeB, liveRefund]));
  assert.strictEqual(ambiguousCall.threw, false);
  const ambiguous = ambiguousCall.value;
  assert.equal(ambiguous != null, true);
  assert.strictEqual(ambiguous.originalId, null);
  assert.strictEqual(ambiguous.label, 'Refund record');

  const delegated = {
    task_id: 'delegated-child',
    parent_ref: 'live-original',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX_B}`, amount: '100' },
  };
  const delegatedLink = linkedRefundInfo(delegated, [liveCharge, delegated]);
  assert.equal(delegatedLink != null, true);
  assert.strictEqual(delegatedLink.kind, 'none');
  assert.strictEqual(delegatedLink.originalId, null);

  const hintRefund = linkedRefundInfo(
    { task_id: 'charge-hint-refund', linked_refund_id: 'refund-hint' },
    [
      { task_id: 'charge-hint-refund', linked_refund_id: 'refund-hint' },
      { task_id: 'refund-hint', act: 'refund' },
    ],
  );
  assert.equal(hintRefund != null, true);
  assert.strictEqual(hintRefund.kind, 'charge');
  assert.strictEqual(hintRefund.refundId, 'refund-hint');

  const hintNonRefund = linkedRefundInfo(
    { task_id: 'charge-hint-plain', linked_refund_id: 'plain-row' },
    [
      { task_id: 'charge-hint-plain', linked_refund_id: 'plain-row' },
      { task_id: 'plain-row', collected: true, evidence: 'collected' },
    ],
  );
  assert.equal(hintNonRefund != null, true);
  assert.strictEqual(hintNonRefund.refundId, 'plain-row');

  const owedCharge = {
    task_id: 'owed-charge',
    refund_status: 'owed',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}`, amount: '2000' },
  };
  const owedRefund = {
    task_id: 'owed-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${TX}` },
    payment: { ref: 'base:owed-refund', amount: '0' },
  };
  const fromOwed = linkedRefundInfo(owedCharge, [owedCharge, owedRefund]);
  assert.equal(fromOwed != null, true);
  assert.strictEqual(fromOwed.kind, 'charge');
  assert.strictEqual(fromOwed.refundId, 'owed-refund');
  assert.strictEqual(fromOwed.originalId, 'owed-charge');

  const refundObjCharge = {
    task_id: 'refund-obj-charge',
    refund: { refund_status: 'owed', payment_ref: `base:${TX}` },
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}`, amount: '2000' },
  };
  const fromRefundObj = linkedRefundInfo(refundObjCharge, [refundObjCharge, owedRefund]);
  assert.equal(fromRefundObj != null, true);
  assert.strictEqual(fromRefundObj.refundId, 'owed-refund');

  const selfCharge = {
    task_id: 'self-charge',
    refund_status: 'owed',
    payment: { ref: `base:${TX}` },
  };
  const self = linkedRefundInfo(selfCharge, [selfCharge]);
  assert.equal(self != null, true);
  assert.strictEqual(self.kind, 'charge');
  assert.strictEqual(self.refundId, null);
  assert.notStrictEqual(self.refundId, 'self-charge');

  const sharedChargeA = {
    task_id: 'shared-charge-a',
    refund_status: 'owed',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}`, amount: '2000' },
  };
  const sharedChargeB = {
    task_id: 'shared-charge-b',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}`, amount: '1500' },
  };
  const sharedRefund = {
    task_id: 'shared-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${TX}` },
    payment: { ref: 'base:shared-refund', amount: '0' },
  };
  const sharedRows = [sharedChargeA, sharedChargeB, sharedRefund];
  const sharedFromACall = callSafe(() => linkedRefundInfo(sharedChargeA, sharedRows));
  const sharedFromBCall = callSafe(() => linkedRefundInfo(sharedChargeB, sharedRows));
  const sharedFromRefundCall = callSafe(() => linkedRefundInfo(sharedRefund, sharedRows));
  assert.strictEqual(sharedFromACall.threw, false);
  assert.strictEqual(sharedFromBCall.threw, false);
  assert.strictEqual(sharedFromRefundCall.threw, false);
  const sharedFromA = sharedFromACall.value;
  const sharedFromB = sharedFromBCall.value;
  const sharedFromRefund = sharedFromRefundCall.value;
  assert.equal(sharedFromA != null, true);
  assert.equal(sharedFromB != null, true);
  assert.equal(sharedFromRefund != null, true);
  assert.strictEqual(sharedFromA.kind, 'charge');
  assert.strictEqual(sharedFromA.refundId, null);
  assert.strictEqual(sharedFromB.kind, 'none');
  assert.strictEqual(sharedFromB.refundId, null);
  assert.strictEqual(sharedFromRefund.originalId, null);
  assert.strictEqual(sharedFromRefund.label, 'Refund record');
});

test('helpers return exact fallbacks for non-object, empty, and edge-case inputs', () => {
  for (const value of [null, undefined, 'text', 123, {}]) {
    assert.strictEqual(isRefundRecord(value), false);
    assert.strictEqual(isRefundRow(value), false);
    assertProof(paidOnceState(value), 'pending', 'Payment pending');
    assertProof(verifiedOfflineState(value), 'pending', 'Not checked yet');
    const linked = linkedRefundInfo(value, []);
    assert.equal(linked != null, true);
    assert.strictEqual(linked.kind, 'none');
    assert.strictEqual(linked.originalId, null);
    assert.strictEqual(linked.refundId, null);
    assert.strictEqual(linked.label, '');
  }

  assert.strictEqual(txHashFromPaymentRef(''), null);
  assert.strictEqual(txHashFromPaymentRef(null), null);
  assert.strictEqual(txHashFromPaymentRef(`eip155:8453:${TX}`), TX);
  assert.strictEqual(txHashFromPaymentRef(`eip155:8453:0x${'ab'.repeat(32)}`), TX);
  assert.strictEqual(paymentTxOf({ payment: { ref: `base:${TX}` } }), TX);
  assert.strictEqual(paymentTxOf({ payment_ref: { tx_hash: TX } }), TX);
  assert.strictEqual(paymentTxOf({ payment: { tx_hash: TX } }), TX);
  const safeStringRef = callSafe(() => paymentTxOf({ payment_ref: TX }));
  assert.strictEqual(safeStringRef.threw, false);
  assert.strictEqual(safeStringRef.value, null);
  assertProof(verifiedOfflineState({ task_id: 'x', verification: { verified: true } }), 'verified', 'Verified');
  assertProof(paidOnceState({ collected: true, evidence: 'UNVERIFIED', payment: { ref: `base:${TX}` } }), 'paid', 'Paid');
  assertProof(paidOnceState({ collected: false, evidence: 'UNVERIFIED', payment: { ref: `base:${TX}` } }), 'pending', 'Payment pending');

  assert.strictEqual(receiptJwsFromPacket({ receipt_jws: '' }), null);
  assert.strictEqual(receiptJwsFromPacket({ receipt_jws: 12 }), null);
  assert.strictEqual(receiptJwsFromPacket({ receipt_jws: 'aaa.bbb.ccc' }), 'aaa.bbb.ccc');
  assert.strictEqual(validateDisputePack({
    schema: 'chit402.acceptance_evidence_packet.v1',
    receipt_jws: '',
    issuer_jws: 'ddd.eee.fff',
  }).ok, false);
  assert.strictEqual(validateDisputePack({
    schema: 'chit402.acceptance_evidence_packet.v1',
    receipt_jws: 12,
    issuer_jws: 'ddd.eee.fff',
  }).ok, false);

  assertProof(acceptedState(paidRow(), { available: false }), 'unavailable', 'Not reviewed');
  assertProof(acceptedState(paidRow(), null), 'unavailable', 'Not reviewed');
  assert.strictEqual(hasSharedTxSiblings(null, []), false);
  assert.strictEqual(hasSharedTxSiblings('text', []), false);
  assert.strictEqual(paymentLogIndexOf(null), null);
  assert.strictEqual(paymentLogIndexOf('text'), null);
  assert.deepEqual(acceptanceRowsForReceipt('text', paidRow(), []), []);
  const strip = proofStripState(null, { available: false });
  assert.equal(strip != null, true);
  assertProof(strip.paidOnce, 'pending', 'Payment pending');
  assertProof(strip.verifiedOffline, 'pending', 'Not checked yet');
  assertProof(strip.accepted, 'unavailable', 'Not reviewed');
});

test('nonce fallback fills 32 bytes and download attaches then removes the anchor', async () => {
  const originalCrypto = globalThis.crypto;
  const originalRandom = Math.random;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalDocument = globalThis.document;
  const originalTimeout = globalThis.setTimeout;
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: null,
    });
    Math.random = () => 0.5;
    const nullCrypto = callSafe(() => randomNonceHex());
    assert.strictEqual(nullCrypto.threw, false);
    assert.strictEqual(nullCrypto.value, '80'.repeat(32));
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { subtle: originalCrypto.subtle },
    });
    Math.random = () => 0.5;
    const fallback = randomNonceHex();
    assert.strictEqual(fallback.length, 64);
    assert.strictEqual(fallback, '80'.repeat(32));
    assert.strictEqual(isNonceHex(fallback), true);

    const clicks = [];
    const attached = [];
    const removed = [];
    const revoked = [];
    const delays = [];
    URL.createObjectURL = () => 'blob:nonce-download';
    URL.revokeObjectURL = (url) => { revoked.push(url); };
    globalThis.setTimeout = (fn, delay) => {
      delays.push(delay);
      return originalTimeout(fn, 0);
    };
    globalThis.document = {
      body: {
        appendChild(node) { attached.push(node); return node; },
        removeChild(node) { removed.push(node); return node; },
      },
      createElement(tag) {
        assert.strictEqual(tag, 'a');
        return {
          href: '',
          download: '',
          click() { clicks.push({ href: this.href, download: this.download, attached: attached.length, removed: removed.length }); },
        };
      },
    };
    downloadJsonFile({ pack: true }, 'chit402-dispute-pack-edge.json');
    assert.strictEqual(clicks.length, 1);
    assert.equal(clicks[0] != null, true);
    assert.strictEqual(clicks[0].download, 'chit402-dispute-pack-edge.json');
    assert.strictEqual(clicks[0].href, 'blob:nonce-download');
    assert.strictEqual(clicks[0].attached, 1);
    assert.strictEqual(clicks[0].removed, 0);
    assert.strictEqual(attached.length, 1);
    assert.strictEqual(removed.length, 1);
    assert.strictEqual(attached[0], removed[0]);
    assert.deepEqual(delays, [1000]);
    await new Promise((resolve) => originalTimeout(resolve, 20));
    assert.deepEqual(revoked, ['blob:nonce-download']);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto });
    Math.random = originalRandom;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    globalThis.document = originalDocument;
    globalThis.setTimeout = originalTimeout;
  }
});

test('remaining proof, refund, nonce, and download branches stay pinned', async () => {
  const zeroTx = `0x${'0a'.repeat(32)}`;
  assert.strictEqual(txHashFromPaymentRef(zeroTx), zeroTx);
  assert.strictEqual(txHashFromPaymentRef(`base:${zeroTx}`), zeroTx);
  const zeroDigest = acceptedState(paidRow({ payment: { ref: `base:${TX}`, log_index: 1 } }), {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      row_digest: '0a'.repeat(32),
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
    acceptance_summary: {
      evaluations: [{
        state: 'reversed',
        counted_row_digests: ['0a'.repeat(32)],
        payment: { tx_hash: TX_B, log_index: 9 },
      }],
    },
  });
  assertProof(zeroDigest, 'reversed', 'Reversed');
  assert.strictEqual(sanitizeReceiptId('chit.9'), 'chit.9');
  assert.strictEqual(sanitizeReceiptId('chit..9'), 'chit-9');
  assert.strictEqual(paymentLogIndexOf({ log_index: '9' }), 9);
  assert.strictEqual(paymentLogIndexOf({ log_index: '10' }), 10);
  assert.strictEqual(paymentLogIndexOf({ log_index: '19' }), 19);
  assert.strictEqual(paymentLogIndexOf({ log_index: '90' }), 90);

  assertProof(paidOnceState({ evidence: 'UNVERIFIED', payment: { ref: 'stripe:abc' } }), 'paid', 'Paid');
  assertProof(paidOnceState({ collected: true, evidence: 'UNVERIFIED', payment: { ref: 'stripe:abc' } }), 'paid', 'Paid');

  const safeNullPaid = callSafe(() => paidOnceState(null));
  assert.strictEqual(safeNullPaid.threw, false);
  assertProof(safeNullPaid.value, 'pending', 'Payment pending');
  const safeNullVerify = callSafe(() => verifiedOfflineState(null));
  assert.strictEqual(safeNullVerify.threw, false);
  assertProof(safeNullVerify.value, 'pending', 'Not checked yet');
  const safeNullRefund = callSafe(() => isRefundRecord(null));
  assert.strictEqual(safeNullRefund.threw, false);
  assert.strictEqual(safeNullRefund.value, false);
  const safeNullLinked = callSafe(() => linkedRefundInfo(null, []));
  assert.strictEqual(safeNullLinked.threw, false);
  assert.equal(safeNullLinked.value != null, true);
  assert.strictEqual(safeNullLinked.value.kind, 'none');

  const safeVerifyText = callSafe(() => verifiedOfflineState({ task_id: 'x', verification: 'text' }));
  assert.strictEqual(safeVerifyText.threw, false);
  assertProof(safeVerifyText.value, 'ready', 'Ready to verify');
  const safeVerifyMissing = callSafe(() => verifiedOfflineState({ task_id: 'x' }));
  assert.strictEqual(safeVerifyMissing.threw, false);
  assertProof(safeVerifyMissing.value, 'ready', 'Ready to verify');
  const safeTx = callSafe(() => paymentTxOf({ payment_ref: TX, payment: { ref: `base:${TX}` } }));
  assert.strictEqual(safeTx.threw, false);
  assert.strictEqual(safeTx.value, TX);

  const paid = paidRow({ payment: { ref: `base:${TX}`, log_index: 1 } });
  const oneSidedLog = acceptedState(
    { task_id: 'solo-log', payment: { ref: `base:${TX}`, log_index: 1 } },
    {
      available: true,
      acceptance_rows: [],
      acceptance_summary: {
        evaluations: [{ state: 'accepted', payment: { tx_hash: TX } }],
      },
    },
  );
  assertProof(oneSidedLog, 'approved', 'Approved');

  const evalMissingTx = acceptedState(paid, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{ state: 'accepted' }],
    },
  });
  assertProof(evalMissingTx, 'pending', 'Not reviewed');

  const receiptMissingTx = acceptedState({ task_id: 'no-pay' }, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assertProof(receiptMissingTx, 'pending', 'Not reviewed');

  const oneRefRows = acceptanceRowsForReceipt(
    [{ schema: 'chit402.buyer_acceptance.v1', outcome: 'accept', receipt_ref: '11'.repeat(32), payment_ref: { tx_hash: TX } }],
    { payment: { ref: `base:${TX}` } },
    [{ task_id: 'solo', payment: { ref: `base:${TX}` } }],
  );
  assert.equal(Array.isArray(oneRefRows), true);
  assert.strictEqual(oneRefRows.length, 1);

  const safeResolved = callSafe(() => acceptedState(paid, {
    available: true,
    acceptance_rows: [
      null,
      {
        schema: 'chit402.buyer_dispute.v1',
        row_digest: '11'.repeat(32),
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_dispute_resolution.v1',
        points_to: '11'.repeat(32),
      },
    ],
  }));
  assert.strictEqual(safeResolved.threw, false);
  assertProof(safeResolved.value, 'pending', 'Not reviewed');

  const hintAmongOthers = linkedRefundInfo(
    { task_id: 'charge-among', linked_refund_id: 'refund-among' },
    [
      { task_id: 'other-refund', act: 'refund' },
      { task_id: 'other-charge', collected: true, evidence: 'collected' },
      { task_id: 'charge-among', linked_refund_id: 'refund-among' },
      { task_id: 'refund-among', act: 'refund' },
    ],
  );
  assert.equal(hintAmongOthers != null, true);
  assert.strictEqual(hintAmongOthers.refundId, 'refund-among');

  const originalAmongOthers = linkedRefundInfo(
    { task_id: 'refund-among-2', act: 'refund', refund_of: 'charge-among-2' },
    [
      { task_id: 'other-charge-2', collected: true, evidence: 'collected' },
      { task_id: 'charge-among-2', collected: true, evidence: 'collected' },
      { task_id: 'refund-among-2', act: 'refund', refund_of: 'charge-among-2' },
    ],
  );
  assert.equal(originalAmongOthers != null, true);
  assert.strictEqual(originalAmongOthers.originalId, 'charge-among-2');

  const liveCharge = {
    task_id: 'pay-original',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX}` },
  };
  const bareCharge = { task_id: 'bare-charge', collected: true, evidence: 'collected' };
  const liveRefund = {
    task_id: 'pay-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${TX}` },
  };
  const uniqueDespiteBare = linkedRefundInfo(liveRefund, [bareCharge, liveCharge, liveRefund]);
  assert.equal(uniqueDespiteBare != null, true);
  assert.strictEqual(uniqueDespiteBare.originalId, 'pay-original');

  const safe409 = await submitAcceptance('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'approve',
    body: { outcome: 'accept' },
  }, async () => jsonResponse(409, ['nope']));
  assertFailedResult(safe409, { unavailable: false, status: 409, message: REVIEW_SAVE_FAILED });

  const originalCrypto = globalThis.crypto;
  const originalRandom = Math.random;
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { subtle: originalCrypto.subtle },
    });
    Math.random = () => 0;
    const zerosCall = callSafe(() => randomNonceHex());
    assert.strictEqual(zerosCall.threw, false);
    assert.strictEqual(zerosCall.value.length, 64);
    assert.strictEqual(zerosCall.value, '00'.repeat(32));
    Math.random = () => 0.999;
    const highCall = callSafe(() => randomNonceHex());
    assert.strictEqual(highCall.threw, false);
    assert.strictEqual(highCall.value.length, 64);
    assert.strictEqual(highCall.value, 'ff'.repeat(32));
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto });
    Math.random = originalRandom;
  }

  const safeHash = await sha256HexUtf8('pin').then(
    (value) => ({ threw: false, value }),
    (error) => ({ threw: true, error }),
  );
  assert.strictEqual(safeHash.threw, false);
  assert.strictEqual(typeof safeHash.value, 'string');
  assert.strictEqual(safeHash.value.length, 64);

  const dispute = disputeTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef: { chain_id: 8453, tx_hash: TX, log_index: 1 },
    pointsTo: '33'.repeat(32),
    reason: 'output_missing',
    evidenceDigest: null,
    rowNonce: 'aa'.repeat(32),
  });
  assert.equal(dispute != null, true);
  assert.equal(dispute.domain != null, true);
  assert.strictEqual(dispute.domain.version, '1');
  const acceptance = acceptanceTypedData({
    receiptRef: '11'.repeat(32),
    paymentRef: { chain_id: 8453, tx_hash: TX, log_index: 1 },
    receivedDigest: '22'.repeat(32),
    windowS: 0,
    signedAt: 1,
    rowNonce: 'aa'.repeat(32),
  });
  assert.equal(acceptance != null, true);
  assert.equal(acceptance.domain != null, true);
  assert.strictEqual(acceptance.domain.version, '1');

  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalDocument = globalThis.document;
  let captured = null;
  URL.createObjectURL = (blob) => {
    captured = blob;
    return 'blob:indent';
  };
  URL.revokeObjectURL = () => {};
  globalThis.document = {
    body: {
      appendChild(node) { return node; },
      removeChild(node) { return node; },
    },
    createElement() {
      return { href: '', download: '', click() {} };
    },
  };
  try {
    downloadJsonFile({ pack: true }, 'chit402-dispute-pack-indent.json');
    assert.equal(captured != null, true);
    const body = await captured.text();
    assert.strictEqual(body, '{\n  "pack": true\n}\n');
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    globalThis.document = originalDocument;
  }
});

test('exported helpers stay safe and exact on nullish and non-object inputs', () => {
  const edges = [null, undefined, 'text', 123, {}];
  for (const value of edges) {
    const refund = callSafe(() => isRefundRecord(value));
    assert.strictEqual(refund.threw, false);
    assert.strictEqual(refund.value, false);

    const paid = callSafe(() => paidOnceState(value));
    assert.strictEqual(paid.threw, false);
    assertProof(paid.value, 'pending', 'Payment pending');

    const verified = callSafe(() => verifiedOfflineState(value));
    assert.strictEqual(verified.threw, false);
    assertProof(verified.value, 'pending', 'Not checked yet');

    const tx = callSafe(() => paymentTxOf(value));
    assert.strictEqual(tx.threw, false);
    assert.strictEqual(tx.value, null);

    const log = callSafe(() => paymentLogIndexOf(value));
    assert.strictEqual(log.threw, false);
    assert.strictEqual(log.value, null);

    const shared = callSafe(() => hasSharedTxSiblings(value, edges));
    assert.strictEqual(shared.threw, false);
    assert.strictEqual(shared.value, false);

    const rows = callSafe(() => acceptanceRowsForReceipt(value, value, value));
    assert.strictEqual(rows.threw, false);
    assert.equal(Array.isArray(rows.value), true);
    assert.strictEqual(rows.value.length, 0);

    const accepted = callSafe(() => acceptedState(value, value, value));
    assert.strictEqual(accepted.threw, false);
    if (value == null) assertProof(accepted.value, 'unavailable', 'Not reviewed');
    else assertProof(accepted.value, 'pending', 'Not reviewed');

    const linked = callSafe(() => linkedRefundInfo(value, value));
    assert.strictEqual(linked.threw, false);
    assert.equal(linked.value != null, true);
    assert.strictEqual(linked.value.kind, 'none');
    assert.strictEqual(linked.value.originalId, null);

    const jws = callSafe(() => receiptJwsFromPacket(value));
    assert.strictEqual(jws.threw, false);
    assert.strictEqual(jws.value, null);

    const pay = callSafe(() => paymentRefFromPacket(value));
    assert.strictEqual(pay.threw, false);
    assert.strictEqual(pay.value, null);

    const pack = callSafe(() => validateDisputePack(value));
    assert.strictEqual(pack.threw, false);
    assert.equal(pack.value != null, true);
    assert.strictEqual(pack.value.ok, false);

    const points = callSafe(() => pointsToForFlag(value, value, 'fallback', value));
    assert.strictEqual(points.threw, false);
    assert.strictEqual(points.value, 'fallback');

    const hash = callSafe(() => txHashFromPaymentRef(value));
    assert.strictEqual(hash.threw, false);
    assert.strictEqual(hash.value, null);

    const strip = callSafe(() => proofStripState(value, { available: false }, value));
    assert.strictEqual(strip.threw, false);
    assert.equal(strip.value != null, true);
    assert.equal(typeof strip.value.checkHref, 'string');
  }

  const missingPayment = callSafe(() => paidOnceState({ evidence: 'UNVERIFIED' }));
  assert.strictEqual(missingPayment.threw, false);
  assertProof(missingPayment.value, 'pending', 'Payment pending');

  const missingLog = callSafe(() => paymentLogIndexOf({ task_id: 'x' }));
  assert.strictEqual(missingLog.threw, false);
  assert.strictEqual(missingLog.value, null);

  const missingSummary = callSafe(() => acceptedState(paidRow(), { available: true, acceptance_rows: [] }));
  assert.strictEqual(missingSummary.threw, false);
  assertProof(missingSummary.value, 'pending', 'Not reviewed');

  const missingEval = callSafe(() => acceptedState(paidRow({ payment: { ref: `base:${TX}`, log_index: 1 } }), {
    available: true,
    acceptance_rows: [],
    acceptance_summary: { evaluations: [{ payment: { tx_hash: TX, log_index: 1 } }] },
  }));
  assert.strictEqual(missingEval.threw, false);
  assertProof(missingEval.value, 'pending', 'Not reviewed');

  const missingRefundTask = callSafe(() => linkedRefundInfo({
    task_id: 'charge-no-refund-task',
    linked_refund_id: '',
    refund: { refund_status: 'owed' },
  }, []));
  assert.strictEqual(missingRefundTask.threw, false);
  assert.equal(missingRefundTask.value != null, true);
  assert.strictEqual(missingRefundTask.value.kind, 'charge');

  const missingOriginal = callSafe(() => linkedRefundInfo({
    task_id: 'refund-no-parent',
    act: 'refund',
  }, [{ task_id: 'other', collected: true }]));
  assert.strictEqual(missingOriginal.threw, false);
  assert.equal(missingOriginal.value != null, true);
  assert.strictEqual(missingOriginal.value.originalId, null);
  assert.strictEqual(missingOriginal.value.label, 'Refund record');
});

test('cream Weekly summary login is gone and /book keeps one sign-in', () => {
  assert.equal(existsSync(join(root, 'src/components/WeeklyBook.tsx')), false);
  const book = read('src/pages/Book.tsx');
  const drawer = read('src/components/BookDetailDrawer.tsx');
  const feed = read('src/components/BookSpendFeed.tsx');
  assert.doesNotMatch(book, /WeeklyBook/);
  assert.doesNotMatch(book, /Weekly summary/);
  assert.match(book, /BookSignInModal/);
  assert.match(book, /handleAccountantPack/);
  assert.match(book, /BookSpecimenPanel/);
  assert.match(book, /rows=\{sourceRows\}/);
  assert.match(book, /onRetryReview/);
  assert.match(drawer, /Paid once/);
  assert.match(drawer, /Verified offline/);
  assert.match(drawer, /Accepted \/ Flagged/);
  assert.match(drawer, /Approve/);
  assert.match(drawer, /Flag issue/);
  assert.match(drawer, /Download Dispute Pack/);
  assert.match(drawer, /checkHref/);
  assert.match(drawer, /actionGen/);
  assert.match(drawer, /reviewPending/);
  assert.match(drawer, /strip.accepted.key === 'flagged'/);
  assert.match(drawer, /strip.accepted.key === 'reversed'/);
  assert.match(drawer, /Retry/);
  assert.match(drawer, /FLAG_NOTE_HASH_HINT/);
  assert.match(drawer, /pointsToForFlag\(row, acceptanceView, receiptRef, rows\)/);
  assert.equal(FLAG_NOTE_HASH_HINT.includes('hash'), true);
  assert.match(book, /acceptanceGen/);
  assert.match(book, /reviewLoading/);
  assert.match(book, /reviewSettled/);
  assert.match(book, /setReviewUnavailable\(false\)/);
  assert.match(book, /setReviewError\(null\)/);
  assert.match(drawer, /reviewSettled/);
  assert.match(drawer, /reviewError/);
  assert.match(drawer, /reviewBlocked/);
  assert.match(feed, /linkedRefundInfo/);
  assert.match(feed, /Open refund/);
  for (const rel of [
    'src/lib/bookPhase2.mjs',
    'src/lib/bookPhase2.d.mts',
    'src/lib/bookAcceptanceSign.ts',
    'src/components/BookDetailDrawer.tsx',
    'src/components/BookSpendFeed.tsx',
    'src/pages/Book.tsx',
    'test/bookPhase2.test.mjs',
  ]) {
    assert.equal(read(rel).includes(EM), false, rel);
  }
});

test('trimming, case, refund links, and fallback helpers stay pinned', async () => {
  const mixedTx = `0x${'AbCd'.repeat(16)}`;
  const lowerTx = mixedTx.toLowerCase();
  const bareTx = lowerTx.slice(2);
  assert.strictEqual(txHashFromPaymentRef(`  ${mixedTx}  `), lowerTx);
  assert.strictEqual(txHashFromPaymentRef(mixedTx.toUpperCase()), lowerTx);
  assert.strictEqual(txHashFromPaymentRef(`  EIP155:8453:${mixedTx}  `), lowerTx);
  assert.strictEqual(txHashFromPaymentRef(`EIP155:8453:${mixedTx.toUpperCase()}`), lowerTx);
  assert.strictEqual(txHashFromPaymentRef('   '), null);
  assert.strictEqual(txHashFromPaymentRef('\t\n'), null);
  assert.strictEqual(txHashFromPaymentRef(`eip155:1:${lowerTx}`), null);
  assert.strictEqual(txHashFromPaymentRef(`eip155:8453:${lowerTx}ff`), null);
  assert.strictEqual(txHashFromPaymentRef('base:'), null);
  assert.strictEqual(paymentTxOf({ payment: { ref: `  ${mixedTx}  ` } }), lowerTx);
  assert.strictEqual(paymentTxOf({ payment_ref: { tx_hash: `  ${mixedTx.toUpperCase()}  ` } }), lowerTx);
  assert.strictEqual(paymentLogIndexOf({ log_index: '  1234  ' }), 1234);
  assert.strictEqual(paymentLogIndexOf({ log_index: '   ' }), null);
  assert.strictEqual(sanitizeReceiptId('  chit-trim-1  '), 'chit-trim-1');

  const paddedDigest = `  ${'Aa'.repeat(32)}  `;
  const paddedReceipt = paidRow({ payment: { ref: `base:${TX}`, log_index: 1 } });
  const digestTrim = acceptedState(paddedReceipt, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      row_digest: paddedDigest,
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
    acceptance_summary: {
      evaluations: [{
        state: 'reversed',
        counted_row_digests: [`  ${'aa'.repeat(32)}  `],
        payment: { tx_hash: TX_B, log_index: 9 },
      }],
    },
  });
  assertProof(digestTrim, 'reversed', 'Reversed');

  const resolutionTrim = acceptedState(paddedReceipt, {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_dispute.v1',
        row_digest: paddedDigest,
        payment_ref: { tx_hash: TX, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_dispute_resolution.v1',
        points_to: `  0x${'AA'.repeat(32)}  `,
      },
    ],
  });
  assertProof(resolutionTrim, 'pending', 'Not reviewed');

  for (const value of [null, undefined, 'text', 42]) {
    const refund = callSafe(() => isRefundRecord(value));
    assert.strictEqual(refund.threw, false);
    assert.strictEqual(refund.value, false);
    const verified = callSafe(() => verifiedOfflineState(value));
    assert.strictEqual(verified.threw, false);
    assertProof(verified.value, 'pending', 'Not checked yet');
  }

  const noPay = { task_id: 'no-pay-row' };
  assert.strictEqual(hasSharedTxSiblings(noPay, [noPay, { task_id: 'other-no-pay' }]), false);
  assert.strictEqual(hasSharedTxSiblings({ task_id: 'empty-pay', payment: { ref: '' } }, [
    { task_id: 'empty-pay', payment: { ref: '' } },
    { task_id: 'empty-pay-2', payment: { ref: '   ' } },
  ]), false);

  const soloPay = { task_id: 'solo-pay', payment: { ref: `base:${TX}` } };
  const twinPay = { task_id: 'twin-pay', payment: { ref: `base:${TX}` } };
  const uniqueAccept = acceptanceRowsForReceipt(
    [{ schema: 'chit402.buyer_acceptance.v1', outcome: 'accept', payment_ref: { tx_hash: TX } }],
    soloPay,
    [soloPay],
  );
  assert.equal(Array.isArray(uniqueAccept), true);
  assert.strictEqual(uniqueAccept.length, 1);
  const sharedAccept = acceptanceRowsForReceipt(
    [{ schema: 'chit402.buyer_acceptance.v1', outcome: 'accept', payment_ref: { tx_hash: TX } }],
    soloPay,
    [soloPay, twinPay],
  );
  assert.equal(Array.isArray(sharedAccept), true);
  assert.strictEqual(sharedAccept.length, 0);

  const noDigestLookup = acceptedState({ task_id: 'no-digest', payment: { ref: `base:${TX}`, log_index: 1 } }, {
    available: true,
    acceptance_rows: [],
    acceptance_summary: {
      evaluations: [{
        state: 'accepted',
        counted_row_digests: ['aa'.repeat(32)],
        payment: { tx_hash: TX, log_index: 1 },
      }],
    },
  });
  assertProof(noDigestLookup, 'approved', 'Approved');

  const emptyRelated = acceptedState(soloPay, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'dispute',
      payment_ref: { tx_hash: TX },
    }],
    acceptance_summary: {
      evaluations: [{ state: 'accepted', payment: { tx_hash: TX } }],
    },
  });
  assertProof(emptyRelated, 'approved', 'Approved');

  const relatedNoDigest = acceptedState(paddedReceipt, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }, {
      schema: 'chit402.buyer_reversal_shortfall.v1',
      points_to: 'aa'.repeat(32),
    }],
  });
  assertProof(relatedNoDigest, 'approved', 'Approved');

  const missingDisputeDigest = acceptedState(paddedReceipt, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_dispute.v1',
      row_digest: '   ',
      payment_ref: { tx_hash: TX, log_index: 1 },
    }],
  });
  assertProof(missingDisputeDigest, 'flagged', 'Flagged');

  const upperCharge = {
    task_id: 'upper-charge',
    collected: true,
    evidence: 'collected',
    payment: { ref: `BASE:${mixedTx}` },
  };
  const lowerRefund = {
    task_id: 'lower-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${lowerTx}` },
    payment: { ref: 'base:lower-refund', amount: '0' },
  };
  const caseFromRefund = linkedRefundInfo(lowerRefund, [upperCharge, lowerRefund]);
  assert.equal(caseFromRefund != null, true);
  assert.strictEqual(caseFromRefund.originalId, 'upper-charge');
  assert.strictEqual(caseFromRefund.label, 'Linked to the original charge');
  const owedUpper = { ...upperCharge, refund_status: 'owed' };
  const caseFromCharge = linkedRefundInfo(owedUpper, [owedUpper, lowerRefund]);
  assert.equal(caseFromCharge != null, true);
  assert.strictEqual(caseFromCharge.refundId, 'lower-refund');

  const labelCharge = {
    task_id: 'label-charge',
    collected: true,
    evidence: 'collected',
    payment: { ref: 'Rail:Sample-Pay' },
  };
  const labelRefund = {
    task_id: 'label-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: 'rail:sample-pay' },
  };
  const labelLink = linkedRefundInfo(labelRefund, [labelCharge, labelRefund]);
  assert.equal(labelLink != null, true);
  assert.strictEqual(labelLink.originalId, 'label-charge');

  const bareCharge = {
    task_id: 'bare-hash-charge',
    collected: true,
    evidence: 'collected',
    payment: { ref: bareTx },
  };
  const prefixedRefund = {
    task_id: 'prefixed-hash-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: lowerTx },
  };
  const bareLink = linkedRefundInfo(prefixedRefund, [bareCharge, prefixedRefund]);
  assert.equal(bareLink != null, true);
  assert.strictEqual(bareLink.originalId, 'bare-hash-charge');
  const reverseBare = linkedRefundInfo(
    { ...bareCharge, task_id: 'bare-hash-charge', refund_status: 'owed' },
    [{ ...bareCharge, refund_status: 'owed' }, prefixedRefund],
  );
  assert.equal(reverseBare != null, true);
  assert.strictEqual(reverseBare.refundId, 'prefixed-hash-refund');

  const objectCharge = {
    task_id: 'object-ref-charge',
    collected: true,
    evidence: 'collected',
    payment_ref: { tx_hash: lowerTx },
  };
  const objectRefund = {
    task_id: 'object-ref-refund',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${lowerTx}` },
  };
  const objectLink = linkedRefundInfo(objectRefund, [objectCharge, objectRefund]);
  assert.equal(objectLink != null, true);
  assert.strictEqual(objectLink.originalId, 'object-ref-charge');
  const objectChargeLink = linkedRefundInfo(
    { ...objectCharge, refund_status: 'owed' },
    [{ ...objectCharge, refund_status: 'owed' }, objectRefund],
  );
  assert.equal(objectChargeLink != null, true);
  assert.strictEqual(objectChargeLink.refundId, 'object-ref-refund');

  const txOnlyRefund = {
    task_id: 'tx-only-refund',
    evidence: 'refund_owed',
    refund: { tx_hash: lowerTx },
  };
  const txOnlyLink = linkedRefundInfo(txOnlyRefund, [bareCharge, txOnlyRefund]);
  assert.equal(txOnlyLink != null, true);
  assert.strictEqual(txOnlyLink.originalId, 'bare-hash-charge');

  const emptyChargeA = { task_id: 'empty-a', collected: true, evidence: 'collected' };
  const emptyChargeB = { task_id: 'empty-b', collected: true, evidence: 'collected', payment: { ref: '  ' } };
  const emptyRefund = { task_id: 'empty-refund', evidence: 'refund_owed', payment: { ref: '' } };
  const emptyFromRefund = linkedRefundInfo(emptyRefund, [emptyChargeA, emptyChargeB, emptyRefund]);
  assert.equal(emptyFromRefund != null, true);
  assert.strictEqual(emptyFromRefund.originalId, null);
  assert.strictEqual(emptyFromRefund.label, 'Refund record');
  const emptyFromCharge = linkedRefundInfo(
    { ...emptyChargeA, refund_status: 'owed' },
    [{ ...emptyChargeA, refund_status: 'owed' }, emptyRefund],
  );
  assert.equal(emptyFromCharge != null, true);
  assert.strictEqual(emptyFromCharge.kind, 'charge');
  assert.strictEqual(emptyFromCharge.refundId, null);

  const twoRefundCharge = {
    task_id: 'two-refund-charge',
    refund_status: 'owed',
    collected: true,
    evidence: 'collected',
    payment: { ref: `base:${TX_B}` },
  };
  const twoRefundA = {
    task_id: 'two-refund-a',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${TX_B}` },
  };
  const twoRefundB = {
    task_id: 'two-refund-b',
    evidence: 'refund_owed',
    refund: { payment_ref: `base:${TX_B}` },
  };
  const twoRefunds = linkedRefundInfo(twoRefundCharge, [twoRefundCharge, twoRefundA, twoRefundB]);
  assert.equal(twoRefunds != null, true);
  assert.strictEqual(twoRefunds.kind, 'charge');
  assert.strictEqual(twoRefunds.refundId, null);

  const missingHint = linkedRefundInfo(
    { task_id: 'hint-missing-charge', linked_refund_id: 'no-such-refund' },
    [{ task_id: 'hint-missing-charge', linked_refund_id: 'no-such-refund' }],
  );
  assert.equal(missingHint != null, true);
  assert.strictEqual(missingHint.kind, 'charge');
  assert.strictEqual(missingHint.refundId, 'no-such-refund');

  const plainHint = linkedRefundInfo(
    { task_id: 'hint-plain-charge', refund_task_id: 'plain-target' },
    [
      { task_id: 'hint-plain-charge', refund_task_id: 'plain-target' },
      { task_id: 'plain-target', collected: true, evidence: 'collected' },
    ],
  );
  assert.equal(plainHint != null, true);
  assert.strictEqual(plainHint.refundId, 'plain-target');

  const refundHint = linkedRefundInfo(
    { task_id: 'hint-refund-charge', refund: { task_id: 'real-refund-row' } },
    [
      { task_id: 'hint-refund-charge', refund: { task_id: 'real-refund-row' } },
      { task_id: 'real-refund-row', act: 'refund' },
    ],
  );
  assert.equal(refundHint != null, true);
  assert.strictEqual(refundHint.refundId, 'real-refund-row');

  const plainCharge = linkedRefundInfo(
    { task_id: 'plain-charge', collected: true, evidence: 'collected', payment: { ref: `base:${TX}` } },
    [
      { task_id: 'plain-charge', collected: true, evidence: 'collected', payment: { ref: `base:${TX}` } },
      { task_id: 'unrelated-refund', evidence: 'refund_owed', refund: { payment_ref: `base:${TX_B}` } },
    ],
  );
  assert.equal(plainCharge != null, true);
  assert.strictEqual(plainCharge.kind, 'none');
  assert.strictEqual(plainCharge.originalId, null);
  assert.strictEqual(plainCharge.refundId, null);
  assert.strictEqual(plainCharge.label, '');

  assert.strictEqual(reviewErrorMessage(404), REVIEW_UNAVAILABLE);
  assert.strictEqual(reviewErrorMessage(503), REVIEW_UNAVAILABLE);
  assert.strictEqual(reviewErrorMessage(501), REVIEW_SAVE_FAILED);
  assert.strictEqual(packErrorMessage(404), PACK_UNAVAILABLE);
  assert.strictEqual(packErrorMessage(503), PACK_UNAVAILABLE);
  assert.strictEqual(packErrorMessage(501), PACK_UNAVAILABLE);
  assert.strictEqual(flagOffStatus(501), false);

  const badSchema = validateDisputePack({
    schema: 'chit402.other_packet.v1',
    receipt_jws: 'aaa.bbb.ccc',
    issuer_jws: 'ddd.eee.fff',
  });
  assert.equal(badSchema != null, true);
  assert.strictEqual(badSchema.ok, false);
  assert.strictEqual(badSchema.error, 'invalid_packet');
  const missingSchema = validateDisputePack({
    receipt_jws: 'aaa.bbb.ccc',
    issuer_jws: 'ddd.eee.fff',
  });
  assert.equal(missingSchema != null, true);
  assert.strictEqual(missingSchema.ok, false);
  assert.strictEqual(missingSchema.error, 'invalid_packet');

  const originalCrypto = globalThis.crypto;
  const originalRandom = Math.random;
  try {
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: { subtle: originalCrypto.subtle },
    });
    Math.random = () => 0.25;
    const fallback = callSafe(() => randomNonceHex());
    assert.strictEqual(fallback.threw, false);
    assert.strictEqual(typeof fallback.value, 'string');
    assert.strictEqual(fallback.value.length, 64);
    assert.strictEqual(fallback.value, '40'.repeat(32));
    assert.strictEqual(isNonceHex(fallback.value), true);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto });
    Math.random = originalRandom;
  }
});
