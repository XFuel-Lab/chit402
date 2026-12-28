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
  PACK_UNAVAILABLE,
  REVIEW_UNAVAILABLE,
  acceptedState,
  acceptanceReadRequest,
  acceptanceWriteRequest,
  checkHrefForReceipt,
  disputePackFilename,
  disputePackRequest,
  fetchAcceptanceView,
  fetchDisputePack,
  linkedRefundInfo,
  paidOnceState,
  proofStripState,
  sanitizeReceiptId,
  saveAcceptanceReview,
  validateDisputePack,
  verifiedOfflineState,
} from '../src/lib/bookPhase2.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const EM = '\u2014';
const SESSION = 'sess-dummy-phase2';

function read(rel) {
  return readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
  };
}

test('proof strip derives paid, verified, and review labels from the receipt row', () => {
  const paid = {
    task_id: 'chit-paid-1',
    evidence: 'collected',
    collected: true,
    payment: { ref: 'base:0x' + 'ab'.repeat(32), amount: '2000', rail: 'base' },
  };
  const pending = {
    task_id: 'chit-pending-1',
    evidence: 'UNVERIFIED',
    collected: false,
    payment: { ref: '', amount: null, rail: 'stripe' },
  };
  assert.deepEqual(paidOnceState(paid), { key: 'paid', label: 'Paid' });
  assert.deepEqual(verifiedOfflineState(paid), { key: 'verified', label: 'Checked' });
  assert.deepEqual(paidOnceState(pending), { key: 'pending', label: 'Payment pending' });
  assert.deepEqual(verifiedOfflineState(pending), { key: 'pending', label: 'Not checked yet' });

  const approved = proofStripState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_acceptance.v1',
      outcome: 'accept',
      payment_ref: { tx_hash: '0x' + 'ab'.repeat(32), log_index: 1 },
    }],
  });
  assert.equal(approved.paidOnce.label, 'Paid');
  assert.equal(approved.verifiedOffline.label, 'Checked');
  assert.equal(approved.accepted.label, 'Approved');
  assert.equal(approved.checkHref, '/check?id=chit-paid-1');
  assert.equal(approved.checkHref.includes(SESSION), false);

  const flagged = acceptedState(paid, {
    available: true,
    acceptance_rows: [{
      schema: 'chit402.buyer_dispute.v1',
      row_digest: 'cd'.repeat(32),
      payment_ref: { tx_hash: '0x' + 'ab'.repeat(32), log_index: 1 },
    }],
  });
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

  const sharedTx = '0x' + 'ab'.repeat(32);
  const receiptA = { task_id: 'a', payment: { ref: 'base:' + sharedTx } };
  const receiptB = { task_id: 'b', payment: { ref: 'base:' + sharedTx } };
  const sharedView = {
    available: true,
    acceptance_rows: [
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '11'.repeat(32),
        payment_ref: { tx_hash: sharedTx, log_index: 1 },
      },
      {
        schema: 'chit402.buyer_acceptance.v1',
        outcome: 'accept',
        receipt_ref: '22'.repeat(32),
        payment_ref: { tx_hash: sharedTx, log_index: 2 },
      },
    ],
  };
  assert.equal(acceptedState(receiptA, sharedView, [receiptA, receiptB]).label, 'Not reviewed');
  assert.equal(acceptedState({ ...receiptA, receipt_ref: '11'.repeat(32) }, sharedView, [receiptA, receiptB]).label, 'Approved');
});

test('approve and flag requests use session headers and degrade on 404 or 503', async () => {
  const readReq = acceptanceReadRequest('https://api.example.test/v1', { agentId: 7, session: SESSION });
  assert.equal(readReq.url, 'https://api.example.test/v1/agents/7/book/acceptance');
  assert.equal(readReq.headers['X-XFuel-Session'], SESSION);
  assert.equal(readReq.url.includes(SESSION), false);

  const writeReq = acceptanceWriteRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    kind: 'flag',
    body: { reason: 'output_missing' },
  });
  assert.equal(writeReq.url, 'https://api.example.test/v1/agents/7/book/acceptance/dispute');
  assert.equal(writeReq.method, 'POST');
  assert.equal(writeReq.body.session, SESSION);
  assert.equal(writeReq.url.includes(SESSION), false);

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
});

test('dispute pack fetch validates JSON, sanitizes the filename, and degrades on 404 or 503', async () => {
  assert.equal(sanitizeReceiptId('chit id/with space'), 'chit-id-with-space');
  assert.equal(disputePackFilename('chit-abc'), 'chit402-dispute-pack-chit-abc.json');
  assert.equal(disputePackFilename('../etc/passwd'), 'chit402-dispute-pack-etc-passwd.json');

  const req = disputePackRequest('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  });
  assert.equal(req.url, 'https://api.example.test/v1/agents/7/book/acceptance/packet?receipt_id=chit-abc');
  assert.equal(req.headers['X-XFuel-Session'], SESSION);
  assert.equal(req.url.includes(SESSION), false);

  const packet = {
    schema: 'chit402.acceptance_evidence_packet.v1',
    receipt_jws: 'aaa.bbb.ccc',
    issuer_jws: 'ddd.eee.fff',
    derived_state: 'unaccepted',
  };
  assert.equal(validateDisputePack(packet).ok, true);
  assert.equal(validateDisputePack({ schema: 'nope' }).ok, false);

  const downloaded = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(200, packet));
  assert.equal(downloaded.ok, true);
  assert.equal(downloaded.filename, 'chit402-dispute-pack-chit-abc.json');

  for (const status of [404, 503]) {
    const off = await fetchDisputePack('https://api.example.test/v1', {
      agentId: 7,
      session: SESSION,
      receiptId: 'chit-abc',
    }, async () => jsonResponse(status, { error: 'not_found' }));
    assert.equal(off.ok, false);
    assert.equal(off.message, PACK_UNAVAILABLE);
  }

  const bad = await fetchDisputePack('https://api.example.test/v1', {
    agentId: 7,
    session: SESSION,
    receiptId: 'chit-abc',
  }, async () => jsonResponse(200, { schema: 'nope' }));
  assert.equal(bad.ok, false);
  assert.equal(bad.message, PACK_UNAVAILABLE);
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
  assert.equal(fromCharge.kind, 'charge');
  assert.equal(fromCharge.refundId, 'refund-1');
  assert.equal(fromCharge.label, 'This charge has a linked refund');
  const fromRefund = linkedRefundInfo(refund, rows);
  assert.equal(fromRefund.kind, 'refund');
  assert.equal(fromRefund.originalId, 'charge-1');
  assert.equal(fromRefund.label, 'Linked to the original charge');
  assert.equal(linkedRefundInfo({ task_id: 'plain', payment: { ref: 'x' } }, rows).kind, 'none');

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
  assert.match(book, /acceptanceGen/);
  assert.match(book, /reviewLoading/);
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
