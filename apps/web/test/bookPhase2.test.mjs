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
  assert.deepEqual(paidOnceState(null), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(paidOnceState(undefined), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(paidOnceState('nope'), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(paidOnceState({ evidence: 'foreign_ingest', collected: false }), { key: 'paid', label: 'Paid' });
  assert.deepEqual(paidOnceState({ collected: true, evidence: 'UNVERIFIED' }), { key: 'paid', label: 'Paid' });
  assert.deepEqual(paidOnceState({ collected: false, evidence: 'collected' }), { key: 'paid', label: 'Paid' });
  assert.deepEqual(paidOnceState({ collected: false, evidence: 'UNVERIFIED', payment: { ref: TX } }), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(paidOnceState({ evidence: 'policy_blocked', collected: false }), { key: 'blocked', label: 'No payment' });
  assert.deepEqual(paidOnceState({ refund_status: 'owed', collected: false, evidence: 'UNVERIFIED' }), { key: 'refund', label: 'Refund owed' });
  assert.deepEqual(paidOnceState({ refund: { refund_status: 'owed' }, collected: true, evidence: 'collected' }), { key: 'refund', label: 'Paid, refund owed' });
  assert.deepEqual(paidOnceState({ event: 'refund_owed', collected: false }), { key: 'refund', label: 'Refund owed' });

  assert.deepEqual(verifiedOfflineState(null), { key: 'pending', label: 'Not checked yet' });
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

  assert.equal(paymentTxOf(null), null);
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
  assert.equal(reviewErrorMessage(409), REVIEW_IMMUTABLE);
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
  assert.equal(other409.message, REVIEW_IMMUTABLE);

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
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalDocument = globalThis.document;
  URL.createObjectURL = () => 'blob:phase2';
  URL.revokeObjectURL = (url) => { revoked.push(url); };
  globalThis.document = {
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
    assert.deepEqual(revoked, []);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.deepEqual(revoked, ['blob:phase2']);
  } finally {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    globalThis.document = originalDocument;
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
  assert.equal(linkedRefundInfo(null, rows).kind, 'none');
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
  assert.equal(isRefundRecord(delegated), false);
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
