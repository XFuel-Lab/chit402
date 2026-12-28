/**
 * /book Phase 2 helpers: proof strip, buyer review, dispute pack, linked refunds.
 * Pure logic plus fetch wrappers. Session stays in the request header, never in a URL.
 */

export const ACCEPTANCE_PACKET_SCHEMA = 'chit402.acceptance_evidence_packet.v1';
export const REVIEW_UNAVAILABLE = 'Review is not available on this book yet.';
export const PACK_UNAVAILABLE = 'Dispute pack is not available right now.';
export const REVIEW_SAVE_FAILED = 'Could not save this review. Try again.';
export const REVIEW_LOAD_FAILED = 'Could not load review state. Try again.';
export const REVIEW_IMMUTABLE = 'This receipt already has a final review recorded.';
export const REVIEW_NEEDS_WALLET = 'Connect the wallet that paid this call, then try again.';
export const REVIEW_NEEDS_DETAILS = 'This receipt is missing payment details needed to save a review.';
export const REVIEW_SAMPLE = 'Open your live book to review this receipt.';
export const FLAG_NOTE_HASH_HINT = 'Only a hash of this note is saved. The note text itself is not stored.';
export const FLAG_REASONS = Object.freeze([
  { id: 'output_missing', label: 'The result was missing' },
  { id: 'wrong_model', label: 'The wrong model ran' },
  { id: 'double_charge', label: 'This looks like a double charge' },
]);

const TX_HASH = /^0x[0-9a-f]{64}$/;
const HEX32 = /^(0x)?[0-9a-f]{64}$/;
const NONCE_HEX = /^[0-9a-f]{64}$/;
const RECEIPT_ID_MAX = 80;

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTxHash(value) {
  const raw = text(value).toLowerCase();
  if (!raw) return null;
  const hex = raw.startsWith('0x') ? raw : `0x${raw}`;
  return TX_HASH.test(hex) ? hex : null;
}

export function txHashFromPaymentRef(ref) {
  const raw = text(ref).toLowerCase();
  if (!raw) return null;
  const direct = normalizeTxHash(raw);
  if (direct) return direct;
  if (raw.startsWith('base:')) return normalizeTxHash(raw.slice(5));
  if (raw.startsWith('eip155:8453:')) return normalizeTxHash(raw.slice('eip155:8453:'.length));
  return null;
}

export function sanitizeReceiptId(receiptId) {
  const raw = typeof receiptId === 'string' || typeof receiptId === 'number'
    ? String(receiptId).trim()
    : '';
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, RECEIPT_ID_MAX);
  return cleaned || 'receipt';
}

export function sanitizeDisputePackFilename(receiptId) {
  return `chit402-dispute-pack-${sanitizeReceiptId(receiptId)}.json`;
}

export function disputePackFilename(receiptId) {
  return sanitizeDisputePackFilename(receiptId);
}

export function checkHrefForReceipt(receiptId) {
  return `/check?id=${encodeURIComponent(String(receiptId || ''))}`;
}

export function isRefundRecord(row) {
  if (!row || typeof row !== 'object') return false;
  return row.act === 'refund'
    || row.evidence === 'refund_owed'
    || row.event === 'refund_owed';
}

export function paidOnceState(row) {
  if (!row || typeof row !== 'object') {
    return { key: 'pending', label: 'Payment pending' };
  }
  if (isRefundRecord(row)) return { key: 'refund', label: 'Refund owed' };
  const refundOwed = row.refund_status === 'owed' || Boolean(row.refund);
  const paid = row.collected === true
    || row.evidence === 'collected'
    || row.evidence === 'foreign_ingest'
    || Boolean(txHashFromPaymentRef(row.payment?.ref) || text(row.payment?.ref));
  if (refundOwed && paid) return { key: 'refund', label: 'Paid, refund owed' };
  if (refundOwed) return { key: 'refund', label: 'Refund owed' };
  if (paid && (row.collected !== false || row.evidence === 'collected' || row.evidence === 'foreign_ingest')) {
    return { key: 'paid', label: 'Paid' };
  }
  if (row.evidence === 'policy_blocked') return { key: 'blocked', label: 'No payment' };
  return { key: 'pending', label: 'Payment pending' };
}

function hasOfflineVerification(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.offline_verified === true || row.verified_offline === true) return true;
  if (isPlainObject(row.verification) && (row.verification.ok === true || row.verification.verified === true)) {
    return true;
  }
  return false;
}

export function verifiedOfflineState(row) {
  if (!row || typeof row !== 'object') {
    return { key: 'pending', label: 'Not checked yet' };
  }
  if (hasOfflineVerification(row)) {
    return { key: 'verified', label: 'Verified' };
  }
  if (row.evidence === 'policy_blocked') {
    return { key: 'pending', label: 'Not checked yet' };
  }
  if (text(row.task_id)) {
    return { key: 'ready', label: 'Ready to verify' };
  }
  return { key: 'pending', label: 'Not checked yet' };
}

function rowDigest(row) {
  const digest = text(row?.row_digest || row?.signed_digest).toLowerCase().replace(/^0x/, '');
  return HEX32.test(digest) ? digest.replace(/^0x/, '') : '';
}

export function paymentTxOf(row) {
  if (isPlainObject(row?.payment_ref) && text(row.payment_ref.tx_hash)) {
    return normalizeTxHash(row.payment_ref.tx_hash);
  }
  if (isPlainObject(row?.payment) && text(row.payment.tx_hash)) {
    return normalizeTxHash(row.payment.tx_hash);
  }
  return txHashFromPaymentRef(row?.payment?.ref);
}

export function paymentLogIndexOf(row) {
  const raw = row?.payment_ref?.log_index ?? row?.payment?.log_index ?? row?.log_index;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function hexRef(value) {
  return text(value).toLowerCase().replace(/^0x/, '');
}

function receiptRefsForTx(list, tx) {
  const refs = new Set();
  for (const row of list) {
    if (paymentTxOf(row) !== tx) continue;
    const ref = hexRef(row.receipt_ref);
    if (ref) refs.add(ref);
  }
  return refs;
}

export function hasSharedTxSiblings(receiptRow, siblingRows) {
  const tx = paymentTxOf(receiptRow);
  if (!tx) return false;
  const list = Array.isArray(siblingRows) ? siblingRows : [];
  return list.filter((item) => item && paymentTxOf(item) === tx).length > 1;
}

export function acceptanceRowsForReceipt(acceptanceRows, receiptRow, siblingRows) {
  const list = Array.isArray(acceptanceRows) ? acceptanceRows.filter(isPlainObject) : [];
  const tx = paymentTxOf(receiptRow);
  const receiptRef = hexRef(receiptRow?.receipt_ref);
  const receiptLog = paymentLogIndexOf(receiptRow);
  const sharedTx = hasSharedTxSiblings(receiptRow, siblingRows);
  return list.filter((row) => {
    const rowRef = hexRef(row.receipt_ref);
    if (receiptRef && rowRef) return rowRef === receiptRef;
    const rowTx = paymentTxOf(row);
    if (!tx || !rowTx || tx !== rowTx) return false;
    const rowLog = paymentLogIndexOf(row);
    if (receiptLog != null && rowLog != null) return receiptLog === rowLog;
    if (sharedTx) return false;
    return receiptRefsForTx(list, tx).size <= 1;
  });
}

function resolutionMatches(row, digest) {
  return text(row?.points_to).toLowerCase().replace(/^0x/, '') === digest;
}

function evaluationForReceipt(evaluations, receiptRow, siblingRows, related) {
  const relatedDigests = new Set(
    (Array.isArray(related) ? related : []).map((row) => rowDigest(row)).filter(Boolean),
  );
  if (relatedDigests.size) {
    const byDigest = evaluations.find((item) => {
      const counted = Array.isArray(item?.counted_row_digests) ? item.counted_row_digests : [];
      return counted.some((digest) => relatedDigests.has(hexRef(digest)));
    });
    if (byDigest) return byDigest;
  }
  const tx = paymentTxOf(receiptRow);
  const receiptLog = paymentLogIndexOf(receiptRow);
  const sharedTx = hasSharedTxSiblings(receiptRow, siblingRows);
  return evaluations.find((item) => {
    const itemTx = paymentTxOf(item);
    if (!tx || !itemTx || tx !== itemTx) return false;
    const itemLog = paymentLogIndexOf(item);
    if (receiptLog != null && itemLog != null) return receiptLog === itemLog;
    if (sharedTx) return false;
    return evaluations.filter((other) => paymentTxOf(other) === tx).length <= 1;
  }) || null;
}

function relatedAcceptanceReversed(acceptanceRows, related) {
  const digests = new Set(
    (Array.isArray(related) ? related : [])
      .filter((row) => row.schema === 'chit402.buyer_acceptance.v1')
      .map((row) => rowDigest(row))
      .filter(Boolean),
  );
  if (!digests.size) return false;
  const list = Array.isArray(acceptanceRows) ? acceptanceRows.filter(isPlainObject) : [];
  return list.some((row) => (
    row.schema === 'chit402.buyer_reversal_shortfall.v1' && digests.has(hexRef(row.points_to))
  ));
}

export function acceptedState(receiptRow, acceptanceView, siblingRows) {
  if (!acceptanceView || acceptanceView.available === false) {
    return { key: 'unavailable', label: 'Not reviewed' };
  }
  if (acceptanceView.error === true) {
    return { key: 'error', label: 'Could not load review' };
  }
  if (acceptanceView.loading === true) {
    return { key: 'loading', label: 'Checking review' };
  }
  const related = acceptanceRowsForReceipt(acceptanceView.acceptance_rows, receiptRow, siblingRows);
  const disputes = related.filter((row) => row.schema === 'chit402.buyer_dispute.v1');
  const resolutions = (Array.isArray(acceptanceView.acceptance_rows) ? acceptanceView.acceptance_rows : [])
    .filter((row) => isPlainObject(row) && row.schema === 'chit402.buyer_dispute_resolution.v1');
  const openDispute = disputes.find((dispute) => {
    const digest = rowDigest(dispute);
    if (!digest) return true;
    return !resolutions.some((row) => resolutionMatches(row, digest));
  });
  if (openDispute) return { key: 'flagged', label: 'Flagged' };
  const evaluations = Array.isArray(acceptanceView.acceptance_summary?.evaluations)
    ? acceptanceView.acceptance_summary.evaluations.filter(isPlainObject)
    : [];
  const evaluation = evaluationForReceipt(evaluations, receiptRow, siblingRows, related);
  if (evaluation?.state === 'disputed') return { key: 'flagged', label: 'Flagged' };
  if (evaluation?.state === 'reversed' || evaluation?.reversed === true) {
    return { key: 'reversed', label: 'Reversed' };
  }
  if (relatedAcceptanceReversed(acceptanceView.acceptance_rows, related)) {
    return { key: 'reversed', label: 'Reversed' };
  }
  if (related.some((row) => row.schema === 'chit402.buyer_acceptance.v1' && row.outcome === 'accept')) {
    return { key: 'approved', label: 'Approved' };
  }
  if (evaluation?.state === 'accepted') {
    return { key: 'approved', label: 'Approved' };
  }
  return { key: 'pending', label: 'Not reviewed' };
}

export function proofStripState(receiptRow, acceptanceView, siblingRows) {
  return {
    paidOnce: paidOnceState(receiptRow),
    verifiedOffline: verifiedOfflineState(receiptRow),
    accepted: acceptedState(receiptRow, acceptanceView, siblingRows),
    checkHref: checkHrefForReceipt(receiptRow?.task_id),
  };
}

export function proofStrip(receiptRow, acceptanceView, siblingRows) {
  return proofStripState(receiptRow, acceptanceView, siblingRows);
}

export function buildProofStrip(receiptRow, acceptanceView, siblingRows) {
  return proofStripState(receiptRow, acceptanceView, siblingRows);
}

export function isRefundRow(row) {
  return isRefundRecord(row);
}

function refundLinkId(row) {
  return text(row?.linked_refund_id || row?.refund_task_id || row?.refund?.task_id);
}

function originalChargeId(row) {
  return text(row?.refund_of || row?.original_task_id || (isRefundRecord(row) ? row?.parent_ref : ''));
}

function addPaymentKey(keys, value) {
  const raw = text(value).toLowerCase();
  if (!raw) return;
  keys.add(raw);
  const tx = txHashFromPaymentRef(raw);
  if (tx) {
    keys.add(tx);
    keys.add(tx.slice(2));
  }
}

function chargePaymentKeys(row) {
  const keys = new Set();
  addPaymentKey(keys, row?.payment?.ref);
  addPaymentKey(keys, row?.payment?.tx_hash);
  if (isPlainObject(row?.payment_ref)) addPaymentKey(keys, row.payment_ref.tx_hash);
  else addPaymentKey(keys, row?.payment_ref);
  return keys;
}

function refundPaymentKeys(row) {
  const keys = chargePaymentKeys(row);
  if (isPlainObject(row?.refund)) {
    addPaymentKey(keys, row.refund.payment_ref);
    addPaymentKey(keys, row.refund.tx_hash);
  }
  return keys;
}

function paymentKeysOverlap(left, right) {
  if (!left.size || !right.size) return false;
  for (const key of left) {
    if (right.has(key)) return true;
  }
  return false;
}

function uniqueChargeForRefundPayment(row, list) {
  const refundKeys = refundPaymentKeys(row);
  if (!refundKeys.size) return null;
  const matches = list.filter((item) => (
    item
    && typeof item === 'object'
    && item.task_id
    && item.task_id !== row.task_id
    && !isRefundRecord(item)
    && paymentKeysOverlap(refundKeys, chargePaymentKeys(item))
  ));
  return matches.length === 1 ? matches[0] : null;
}

function uniqueRefundForChargePayment(row, list) {
  const chargeKeys = chargePaymentKeys(row);
  if (!chargeKeys.size) return null;
  const matches = list.filter((item) => (
    item
    && typeof item === 'object'
    && item.task_id
    && item.task_id !== row.task_id
    && isRefundRecord(item)
    && paymentKeysOverlap(chargeKeys, refundPaymentKeys(item))
  ));
  if (matches.length !== 1) return null;
  const refund = matches[0];
  const original = uniqueChargeForRefundPayment(refund, list);
  if (!original || original.task_id !== row.task_id) return null;
  return refund;
}

function refundRowForCharge(row, list, refundIdHint) {
  if (refundIdHint) {
    return list.find((item) => item && item.task_id === refundIdHint && isRefundRecord(item))
      || list.find((item) => item && item.task_id === refundIdHint)
      || null;
  }
  return list.find((item) => item && item.task_id !== row.task_id && isRefundRecord(item) && (
    originalChargeId(item) === row.task_id
  )) || uniqueRefundForChargePayment(row, list);
}

export function linkedRefundInfo(row, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!row || typeof row !== 'object') {
    return { kind: 'none', originalId: null, refundId: null, label: '' };
  }
  if (isRefundRecord(row)) {
    const originalId = originalChargeId(row);
    const original = originalId
      ? list.find((item) => item && item.task_id === originalId)
      : list.find((item) => item && item.task_id !== row.task_id && refundLinkId(item) === row.task_id)
        || uniqueChargeForRefundPayment(row, list);
    return {
      kind: 'refund',
      originalId: original?.task_id || originalId || null,
      refundId: row.task_id,
      label: original?.task_id || originalId ? 'Linked to the original charge' : 'Refund record',
    };
  }
  const refundIdHint = refundLinkId(row);
  if (row.refund_status === 'owed' || row.refund || refundIdHint) {
    const refund = refundRowForCharge(row, list, refundIdHint);
    return {
      kind: 'charge',
      originalId: row.task_id,
      refundId: refund?.task_id || refundIdHint || null,
      label: 'This charge has a linked refund',
    };
  }
  const child = refundRowForCharge(row, list, '');
  if (child) {
    return {
      kind: 'charge',
      originalId: row.task_id,
      refundId: child.task_id,
      label: 'This charge has a linked refund',
    };
  }
  return { kind: 'none', originalId: null, refundId: null, label: '' };
}

export function flagOffStatus(status) {
  return status === 404 || status === 503;
}

export function reviewErrorMessage(status, fallback = REVIEW_SAVE_FAILED) {
  if (flagOffStatus(status)) return REVIEW_UNAVAILABLE;
  if (status === 401 || status === 403) return 'Open your book with the book key, then try again.';
  return fallback;
}

export function packErrorMessage(status) {
  if (flagOffStatus(status)) return PACK_UNAVAILABLE;
  if (status === 401 || status === 403) return 'Open your book with the book key, then try again.';
  return PACK_UNAVAILABLE;
}

export function acceptanceReadRequest(apiV1, params) {
  const base = String(apiV1 || '').replace(/\/$/, '');
  return {
    url: `${base}/agents/${params.agentId}/book/acceptance`,
    method: 'GET',
    headers: { 'X-XFuel-Session': params.session },
  };
}

export function acceptanceWriteRequest(apiV1, params) {
  const base = String(apiV1 || '').replace(/\/$/, '');
  const path = params.kind === 'flag' ? '/book/acceptance/dispute' : '/book/acceptance';
  return {
    url: `${base}/agents/${params.agentId}${path}`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-XFuel-Session': params.session,
    },
    body: { ...params.body, session: params.session },
  };
}

export function disputePackRequest(apiV1, params) {
  const base = String(apiV1 || '').replace(/\/$/, '');
  const qs = new URLSearchParams({ receipt_id: String(params.receiptId || '') });
  return {
    url: `${base}/agents/${params.agentId}/book/acceptance/packet?${qs}`,
    method: 'GET',
    headers: { 'X-XFuel-Session': params.session },
  };
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function fetchAcceptanceView(apiV1, params, fetchImpl = globalThis.fetch) {
  const req = acceptanceReadRequest(apiV1, params);
  let res;
  try {
    res = await fetchImpl(req.url, { method: req.method, headers: req.headers });
  } catch {
    return { ok: false, unavailable: false, status: 0, message: REVIEW_LOAD_FAILED };
  }
  if (flagOffStatus(res.status)) {
    return { ok: false, unavailable: true, status: res.status, message: REVIEW_UNAVAILABLE };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, unavailable: false, status: res.status, message: reviewErrorMessage(res.status) };
  }
  if (!res.ok) {
    return { ok: false, unavailable: false, status: res.status, message: REVIEW_LOAD_FAILED };
  }
  const data = await readJson(res);
  if (!isPlainObject(data)) {
    return { ok: false, unavailable: false, status: res.status, message: REVIEW_LOAD_FAILED };
  }
  return {
    ok: true,
    data: {
      available: true,
      acceptance_summary: data.acceptance_summary || null,
      acceptance_rows: Array.isArray(data.acceptance_rows) ? data.acceptance_rows : [],
      finalized_block: data.finalized_block || null,
    },
  };
}

export async function saveAcceptanceReview(apiV1, params, fetchImpl = globalThis.fetch) {
  const req = acceptanceWriteRequest(apiV1, params);
  let res;
  try {
    res = await fetchImpl(req.url, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body),
    });
  } catch {
    return { ok: false, unavailable: false, status: 0, message: REVIEW_SAVE_FAILED };
  }
  if (flagOffStatus(res.status)) {
    return { ok: false, unavailable: true, status: res.status, message: REVIEW_UNAVAILABLE };
  }
  const data = await readJson(res);
  if (!res.ok) {
    if (res.status === 409 && isPlainObject(data) && data.error === 'acceptance_immutable') {
      return { ok: false, unavailable: false, status: 409, message: REVIEW_IMMUTABLE };
    }
    return {
      ok: false,
      unavailable: false,
      status: res.status,
      message: reviewErrorMessage(res.status),
    };
  }
  if (!isPlainObject(data) || data.ok !== true) {
    return { ok: false, unavailable: false, status: res.status, message: REVIEW_SAVE_FAILED };
  }
  return { ok: true, data };
}

export function validateDisputePack(payload) {
  if (!isPlainObject(payload)) return { ok: false, error: 'invalid_packet' };
  if (payload.schema !== ACCEPTANCE_PACKET_SCHEMA) return { ok: false, error: 'invalid_packet' };
  if (typeof payload.receipt_jws !== 'string' || !payload.receipt_jws) {
    return { ok: false, error: 'invalid_packet' };
  }
  if (typeof payload.issuer_jws !== 'string' || !payload.issuer_jws) {
    return { ok: false, error: 'invalid_packet' };
  }
  return { ok: true, packet: payload };
}

export async function fetchDisputePack(apiV1, params, fetchImpl = globalThis.fetch) {
  const req = disputePackRequest(apiV1, params);
  let res;
  try {
    res = await fetchImpl(req.url, { method: req.method, headers: req.headers });
  } catch {
    return { ok: false, unavailable: false, status: 0, message: PACK_UNAVAILABLE };
  }
  if (flagOffStatus(res.status) || !res.ok) {
    return {
      ok: false,
      unavailable: flagOffStatus(res.status),
      status: res.status,
      message: packErrorMessage(res.status),
    };
  }
  const data = await readJson(res);
  const checked = validateDisputePack(data);
  if (!checked.ok) {
    return { ok: false, unavailable: false, status: res.status, message: PACK_UNAVAILABLE };
  }
  return {
    ok: true,
    packet: checked.packet,
    filename: disputePackFilename(params.receiptId),
  };
}

export const fetchAcceptances = fetchAcceptanceView;
export const submitAcceptance = saveAcceptanceReview;
export const fetchDisputePacket = fetchDisputePack;

export function receiptJwsFromPacket(packet) {
  return typeof packet?.receipt_jws === 'string' && packet.receipt_jws ? packet.receipt_jws : null;
}

export function paymentRefFromPacket(packet) {
  const ref = packet?.payment_ref;
  if (!isPlainObject(ref)) return null;
  const tx = normalizeTxHash(ref.tx_hash);
  const logIndex = paymentLogIndexOf({ log_index: ref.log_index });
  if (!tx || logIndex == null) return null;
  const chainId = ref.chain_id == null ? 8453 : Number(ref.chain_id);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return null;
  return {
    chain_id: chainId,
    tx_hash: tx,
    log_index: logIndex,
  };
}

export async function sha256HexUtf8(value) {
  const input = String(value || '');
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isNonceHex(value) {
  return typeof value === 'string' && NONCE_HEX.test(value);
}

export function randomNonceHex() {
  const bytes = new Uint8Array(32);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function acceptanceTypedData({ receiptRef, paymentRef, receivedDigest, windowS, signedAt, rowNonce }) {
  return {
    domain: { name: 'Chit402 Acceptance', version: '1', chainId: 8453 },
    types: {
      BuyerAcceptance: [
        { name: 'schema', type: 'string' },
        { name: 'receipt_ref', type: 'bytes32' },
        { name: 'chain_id', type: 'uint256' },
        { name: 'tx_hash', type: 'bytes32' },
        { name: 'log_index', type: 'uint256' },
        { name: 'received_digest', type: 'bytes32' },
        { name: 'outcome', type: 'string' },
        { name: 'window_s', type: 'uint256' },
        { name: 'signed_at', type: 'uint256' },
        { name: 'row_nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'BuyerAcceptance',
    message: {
      schema: 'chit402.buyer_acceptance.v1',
      receipt_ref: `0x${receiptRef}`,
      chain_id: 8453,
      tx_hash: paymentRef.tx_hash,
      log_index: paymentRef.log_index,
      received_digest: `0x${receivedDigest}`,
      outcome: 'accept',
      window_s: windowS == null ? 0 : windowS,
      signed_at: signedAt,
      row_nonce: `0x${rowNonce}`,
    },
  };
}

export function disputeTypedData({ receiptRef, paymentRef, pointsTo, reason, evidenceDigest, rowNonce }) {
  return {
    domain: { name: 'Chit402 Dispute', version: '1', chainId: 8453 },
    types: {
      BuyerDispute: [
        { name: 'schema', type: 'string' },
        { name: 'receipt_ref', type: 'bytes32' },
        { name: 'chain_id', type: 'uint256' },
        { name: 'tx_hash', type: 'bytes32' },
        { name: 'log_index', type: 'uint256' },
        { name: 'points_to', type: 'bytes32' },
        { name: 'reason', type: 'string' },
        { name: 'evidence_digest', type: 'bytes32' },
        { name: 'row_nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'BuyerDispute',
    message: {
      schema: 'chit402.buyer_dispute.v1',
      receipt_ref: `0x${receiptRef}`,
      chain_id: 8453,
      tx_hash: paymentRef.tx_hash,
      log_index: paymentRef.log_index,
      points_to: `0x${pointsTo}`,
      reason,
      evidence_digest: evidenceDigest ? `0x${evidenceDigest}` : `0x${'00'.repeat(32)}`,
      row_nonce: `0x${rowNonce}`,
    },
  };
}

export function approveBody({ receiptRef, receiptJws, paymentRef, receivedDigest, windowS, signedAt, rowNonce, buyerSig }) {
  return {
    outcome: 'accept',
    receipt_ref: receiptRef,
    receipt_jws: receiptJws,
    payment_ref: paymentRef,
    received_digest: receivedDigest,
    window_s: windowS,
    signed_at: signedAt,
    row_nonce: rowNonce,
    buyer_sig: buyerSig,
  };
}

export function flagBody({ receiptRef, receiptJws, paymentRef, pointsTo, reason, evidenceDigest, rowNonce, buyerSig }) {
  return {
    receipt_ref: receiptRef,
    receipt_jws: receiptJws,
    payment_ref: paymentRef,
    points_to: pointsTo,
    reason,
    evidence_digest: evidenceDigest,
    row_nonce: rowNonce,
    buyer_sig: buyerSig,
  };
}

export function pointsToForFlag(receiptRow, acceptanceView, receiptRef, siblingRows) {
  const related = acceptanceRowsForReceipt(acceptanceView?.acceptance_rows, receiptRow, siblingRows);
  const acceptance = related.find((row) => row.schema === 'chit402.buyer_acceptance.v1');
  const digest = acceptance ? rowDigest(acceptance) : '';
  return digest || receiptRef;
}

export function downloadJsonFile(payload, filename) {
  const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
