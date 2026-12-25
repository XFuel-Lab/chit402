/**
 * Buyer acceptance, dispute, resolution, and reversal/shortfall rows.
 *
 * Pure head-to-tail evaluation lives here. File I/O is in the store.
 * Chain reads are supplied by the caller. Timeout is derived, never written.
 *
 * Feature flag CHIT_BUYER_ACCEPTANCE_ENABLED turns on only for exact "1".
 */
import crypto from 'node:crypto';
import { verifyTypedData, getAddress } from 'ethers';
import { buyerAcceptanceEnabled } from './x402-flags.js';
import { BASE_CHAIN_ID } from './buyer-acceptance-chain.js';

export { buyerAcceptanceEnabled };

export const ACCEPTANCE_SCHEMA = 'chit402.buyer_acceptance.v1';
export const DISPUTE_SCHEMA = 'chit402.buyer_dispute.v1';
export const RESOLUTION_SCHEMA = 'chit402.buyer_dispute_resolution.v1';
export const REVERSAL_SCHEMA = 'chit402.buyer_reversal_shortfall.v1';

export const ACCEPTANCE_DOMAIN = Object.freeze({
  name: 'Chit402 Acceptance',
  version: '1',
  chainId: BASE_CHAIN_ID,
});

export const DISPUTE_DOMAIN = Object.freeze({
  name: 'Chit402 Dispute',
  version: '1',
  chainId: BASE_CHAIN_ID,
});

export const RESOLUTION_DOMAIN = Object.freeze({
  name: 'Chit402 Dispute Resolution',
  version: '1',
  chainId: BASE_CHAIN_ID,
});

export const ACCEPTANCE_TYPES = Object.freeze({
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
});

export const DISPUTE_TYPES = Object.freeze({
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
});

export const RESOLUTION_TYPES = Object.freeze({
  BuyerDisputeResolution: [
    { name: 'schema', type: 'string' },
    { name: 'points_to', type: 'bytes32' },
    { name: 'resolution', type: 'string' },
    { name: 'evidence_digest', type: 'bytes32' },
    { name: 'row_nonce', type: 'bytes32' },
  ],
});

export const DISPUTE_REASONS = Object.freeze(['output_missing', 'wrong_model', 'double_charge']);
export const RESOLUTION_OUTCOMES = Object.freeze(['upheld', 'rejected']);
export const REVERSAL_KINDS = Object.freeze(['reversal', 'shortfall']);
export const TIMEOUT_LABEL = 'no buyer statement in the book by T; released by timeout';

const HEX32 = /^(0x)?[0-9a-fA-F]{64}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ZERO32 = `0x${'00'.repeat(32)}`;
const ZERO32_BARE = '00'.repeat(32);
const SIG_RE = /^0x[0-9a-fA-F]{130}$/;
const AMOUNT_RE = /^(0|[1-9][0-9]*)$/;
const REASON_SET = new Set(DISPUTE_REASONS);
const RESOLUTION_SET = new Set(RESOLUTION_OUTCOMES);
const KIND_SET = new Set(REVERSAL_KINDS);
const STRIP_KEYS = new Set(['payer', 'session', 'proof', 'payer_wallet']);

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function fail(status, error, extra = {}) {
  return { ok: false, status, error, ...extra };
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function receiptRefFromJws(jws) {
  if (typeof jws !== 'string' || jws.length === 0) return null;
  return sha256Hex(Buffer.from(jws, 'utf8'));
}

export function canonicalHex32(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!HEX32.test(text)) return null;
  const bare = text.toLowerCase().replace(/^0x/, '');
  return bare;
}

export function canonicalBytes32(value) {
  const bare = canonicalHex32(value);
  return bare ? `0x${bare}` : null;
}

export function isZeroDigest(value) {
  const bare = canonicalHex32(value);
  return !bare || bare === ZERO32_BARE;
}

export function canonicalTxHash(value) {
  if (typeof value !== 'string' || !TX_HASH.test(value.trim())) return null;
  return value.trim().toLowerCase();
}

export function canonicalLogIndex(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

export function canonicalAmount(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return String(value);
  }
  if (typeof value === 'bigint') {
    if (value < 0n) return null;
    return value.toString();
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!AMOUNT_RE.test(text)) return null;
  return text;
}

export function canonicalAgentId(id) {
  if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 1) return String(id);
  if (typeof id !== 'string' || !/^[1-9][0-9]*$/.test(id)) return null;
  return id;
}

export function canonicalPaymentRef(value) {
  if (!isPlainObject(value)) return null;
  const chainId = value.chain_id == null ? BASE_CHAIN_ID : Number(value.chain_id);
  const txHash = canonicalTxHash(value.tx_hash);
  const logIndex = canonicalLogIndex(value.log_index);
  if (chainId !== BASE_CHAIN_ID || !txHash || logIndex == null) return null;
  return { chain_id: BASE_CHAIN_ID, tx_hash: txHash, log_index: logIndex };
}

function windowSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function signedAtSeconds(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function sameAddress(a, b) {
  try {
    return getAddress(String(a)) === getAddress(String(b));
  } catch {
    return false;
  }
}

export function recoverEip712Signer(domain, types, message, signature) {
  if (typeof signature !== 'string' || !SIG_RE.test(signature)) {
    return { ok: false, status: 400, error: 'signer_scheme_unsupported' };
  }
  try {
    const recovered = getAddress(verifyTypedData(domain, types, message, signature));
    return { ok: true, signer: recovered.toLowerCase() };
  } catch {
    return { ok: false, status: 400, error: 'signer_scheme_unsupported' };
  }
}

export function acceptanceTypedMessage(fields) {
  return {
    schema: ACCEPTANCE_SCHEMA,
    receipt_ref: canonicalBytes32(fields.receipt_ref),
    chain_id: BASE_CHAIN_ID,
    tx_hash: fields.payment_ref.tx_hash,
    log_index: fields.payment_ref.log_index,
    received_digest: canonicalBytes32(fields.received_digest),
    outcome: 'accept',
    window_s: fields.window_s == null ? 0 : fields.window_s,
    signed_at: fields.signed_at,
    row_nonce: canonicalBytes32(fields.row_nonce),
  };
}

export function disputeTypedMessage(fields) {
  return {
    schema: DISPUTE_SCHEMA,
    receipt_ref: canonicalBytes32(fields.receipt_ref),
    chain_id: BASE_CHAIN_ID,
    tx_hash: fields.payment_ref.tx_hash,
    log_index: fields.payment_ref.log_index,
    points_to: canonicalBytes32(fields.points_to),
    reason: fields.reason,
    evidence_digest: fields.evidence_digest ? canonicalBytes32(fields.evidence_digest) : ZERO32,
    row_nonce: canonicalBytes32(fields.row_nonce),
  };
}

export function resolutionTypedMessage(fields) {
  return {
    schema: RESOLUTION_SCHEMA,
    points_to: canonicalBytes32(fields.points_to),
    resolution: fields.resolution,
    evidence_digest: fields.evidence_digest ? canonicalBytes32(fields.evidence_digest) : ZERO32,
    row_nonce: canonicalBytes32(fields.row_nonce || ZERO32),
  };
}

export function signedDigestOf(row) {
  const copy = { ...row };
  delete copy.issuer_jws;
  delete copy.row_digest;
  delete copy.finalized_block;
  delete copy.received_at;
  return sha256Hex(Buffer.from(canonicalJson(copy), 'utf8'));
}

export function canonicalJson(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function rowDigestOf(row) {
  if (typeof row?.row_digest === 'string' && canonicalHex32(row.row_digest)) {
    return canonicalHex32(row.row_digest);
  }
  return signedDigestOf(row);
}

export function ignoreCallerChain(body) {
  if (!isPlainObject(body)) return {};
  const next = { ...body };
  delete next.chain;
  return next;
}

export function offerWindowFromReceipt(claims) {
  if (!isPlainObject(claims)) return null;
  const direct = windowSeconds(claims.offer_window_s ?? claims.acceptance_window_s);
  if (direct != null) return direct;
  const offer = claims.offer;
  if (isPlainObject(offer)) {
    const nested = windowSeconds(offer.window_s ?? offer.offer_window_s);
    if (nested != null) return nested;
  }
  return null;
}

export function validateAcceptanceInput(body) {
  const input = ignoreCallerChain(body);
  if (input.outcome !== 'accept') return fail(400, 'outcome_not_accept');
  const receiptRef = canonicalHex32(input.receipt_ref);
  if (!receiptRef) return fail(400, 'invalid_receipt_ref');
  if (typeof input.receipt_jws !== 'string' || input.receipt_jws.length === 0) {
    return fail(400, 'receipt_jws_required');
  }
  if (receiptRefFromJws(input.receipt_jws) !== receiptRef) {
    return fail(400, 'receipt_ref_mismatch');
  }
  const paymentRef = canonicalPaymentRef(input.payment_ref);
  if (!paymentRef) return fail(400, 'invalid_payment_ref');
  if (isZeroDigest(input.received_digest)) return fail(400, 'received_digest_required');
  const receivedDigest = canonicalHex32(input.received_digest);
  const rowNonce = canonicalHex32(input.row_nonce);
  if (!rowNonce) return fail(400, 'invalid_row_nonce');
  const signedAt = signedAtSeconds(input.signed_at);
  if (signedAt == null) return fail(400, 'invalid_signed_at');
  let buyerWindow = null;
  if (input.window_s != null && input.window_s !== '') {
    buyerWindow = windowSeconds(input.window_s);
    if (buyerWindow == null) return fail(400, 'invalid_window_s');
  }
  if (typeof input.buyer_sig !== 'string' || input.buyer_sig.trim() === '') {
    return fail(400, 'buyer_sig_required');
  }
  return {
    ok: true,
    value: {
      schema: ACCEPTANCE_SCHEMA,
      receipt_ref: receiptRef,
      receipt_jws: input.receipt_jws,
      payment_ref: paymentRef,
      received_digest: receivedDigest,
      outcome: 'accept',
      window_s: buyerWindow,
      signed_at: signedAt,
      row_nonce: rowNonce,
      buyer_sig: input.buyer_sig,
      signer: typeof input.signer === 'string' ? input.signer : null,
    },
  };
}

export function validateDisputeInput(body) {
  const input = ignoreCallerChain(body);
  const receiptRef = canonicalHex32(input.receipt_ref);
  if (!receiptRef) return fail(400, 'invalid_receipt_ref');
  const paymentRef = canonicalPaymentRef(input.payment_ref);
  if (!paymentRef) return fail(400, 'invalid_payment_ref');
  const pointsTo = canonicalHex32(input.points_to);
  if (!pointsTo) return fail(400, 'invalid_points_to');
  if (!REASON_SET.has(input.reason)) return fail(400, 'invalid_dispute_reason');
  const rowNonce = canonicalHex32(input.row_nonce);
  if (!rowNonce) return fail(400, 'invalid_row_nonce');
  let evidence = null;
  if (input.evidence_digest != null && input.evidence_digest !== '') {
    if (isZeroDigest(input.evidence_digest)) return fail(400, 'invalid_evidence_digest');
    evidence = canonicalHex32(input.evidence_digest);
    if (!evidence) return fail(400, 'invalid_evidence_digest');
  }
  if (typeof input.buyer_sig !== 'string' || input.buyer_sig.trim() === '') {
    return fail(400, 'buyer_sig_required');
  }
  return {
    ok: true,
    value: {
      schema: DISPUTE_SCHEMA,
      receipt_ref: receiptRef,
      payment_ref: paymentRef,
      points_to: pointsTo,
      reason: input.reason,
      evidence_digest: evidence,
      row_nonce: rowNonce,
      buyer_sig: input.buyer_sig,
      signer: typeof input.signer === 'string' ? input.signer : null,
      receipt_jws: typeof input.receipt_jws === 'string' ? input.receipt_jws : null,
    },
  };
}

export function validateResolutionInput(body) {
  const input = ignoreCallerChain(body);
  const pointsTo = canonicalHex32(input.points_to);
  if (!pointsTo) return fail(400, 'invalid_points_to');
  if (!RESOLUTION_SET.has(input.resolution)) return fail(400, 'invalid_resolution');
  let evidence = null;
  if (input.evidence_digest != null && input.evidence_digest !== '') {
    evidence = canonicalHex32(input.evidence_digest);
    if (!evidence || isZeroDigest(evidence)) return fail(400, 'invalid_evidence_digest');
  } else if (typeof input.evidence === 'string' && canonicalHex32(input.evidence)) {
    evidence = canonicalHex32(input.evidence);
  } else {
    return fail(400, 'evidence_required');
  }
  const rowNonce = input.row_nonce == null ? sha256Hex(Buffer.from(`${pointsTo}:${input.resolution}:${evidence}`, 'utf8')) : canonicalHex32(input.row_nonce);
  if (!rowNonce) return fail(400, 'invalid_row_nonce');
  return {
    ok: true,
    value: {
      schema: RESOLUTION_SCHEMA,
      points_to: pointsTo,
      resolution: input.resolution,
      evidence_digest: evidence,
      row_nonce: rowNonce,
      buyer_sig: typeof input.buyer_sig === 'string' ? input.buyer_sig : null,
    },
  };
}

export function validateReversalInput(body) {
  const input = ignoreCallerChain(body);
  const pointsTo = canonicalHex32(input.points_to);
  if (!pointsTo) return fail(400, 'invalid_points_to');
  if (!KIND_SET.has(input.kind)) return fail(400, 'invalid_kind');
  const amount = canonicalAmount(input.amount);
  if (amount == null || amount === '0' || BigInt(amount) <= 0n) return fail(400, 'invalid_amount');
  const txHash = canonicalTxHash(input.tx_hash ?? input.payment_ref?.tx_hash);
  const logIndex = canonicalLogIndex(input.log_index ?? input.payment_ref?.log_index);
  if (!txHash || logIndex == null) return fail(400, 'invalid_chain_evidence');
  let continuesFrom = null;
  if (input.continues_from != null && input.continues_from !== '') {
    continuesFrom = canonicalHex32(input.continues_from);
    if (!continuesFrom) return fail(400, 'invalid_continues_from');
  }
  let remaining = null;
  if (input.remaining_owed !== undefined) {
    remaining = canonicalAmount(input.remaining_owed);
    if (remaining == null) return fail(400, 'invalid_remaining_owed');
  }
  return {
    ok: true,
    value: {
      schema: REVERSAL_SCHEMA,
      points_to: pointsTo,
      continues_from: continuesFrom,
      kind: input.kind,
      amount,
      remaining_owed: remaining,
      tx_hash: txHash,
      log_index: logIndex,
      block_number: input.block_number == null ? null : canonicalLogIndex(input.block_number),
      block_hash: input.block_hash == null ? null : (canonicalTxHash(input.block_hash) || null),
    },
  };
}

export function bindBuyerSignature({ domain, types, message, buyerSig, claimedSigner, authorizer }) {
  const recovered = recoverEip712Signer(domain, types, message, buyerSig);
  if (!recovered.ok) return fail(400, recovered.error || 'signer_scheme_unsupported');
  if (!sameAddress(recovered.signer, authorizer)) {
    return fail(400, 'signer_mismatch');
  }
  if (claimedSigner && !sameAddress(claimedSigner, recovered.signer)) {
    return fail(400, 'signer_mismatch');
  }
  return { ok: true, signer: recovered.signer };
}

export function findRowByDigest(rows, digest) {
  const want = canonicalHex32(digest);
  if (!want) return null;
  const list = Array.isArray(rows) ? rows : [];
  return list.find((row) => rowDigestOf(row) === want) || null;
}

export function decideNonceAppend(rows, { rowNonce, signedDigest }) {
  const list = Array.isArray(rows) ? rows : [];
  const nonce = canonicalHex32(rowNonce);
  const digest = canonicalHex32(signedDigest);
  const byDigest = list.find((row) => canonicalHex32(row.signed_digest) === digest);
  if (byDigest) return { ok: true, idempotent: true, row: byDigest };
  const byNonce = list.find((row) => canonicalHex32(row.row_nonce) === nonce);
  if (byNonce) {
    if (canonicalHex32(byNonce.signed_digest) === digest) {
      return { ok: true, idempotent: true, row: byNonce };
    }
    return fail(409, 'row_nonce_conflict');
  }
  return { ok: true, idempotent: false };
}

export function decidePointsTo(rows, digest, { agentId, schemas }) {
  const want = canonicalHex32(digest);
  if (!want) return fail(400, 'invalid_points_to');
  const found = findRowByDigest(rows, want);
  if (!found) return fail(409, 'points_to_unknown');
  if (String(found.agent_id) !== String(agentId)) return fail(409, 'points_to_cross_agent');
  if (Array.isArray(schemas) && schemas.length > 0 && !schemas.includes(found.schema)) {
    return fail(409, 'points_to_unknown');
  }
  return { ok: true, row: found };
}

function paymentKey(row) {
  const ref = row?.payment_ref;
  if (!isPlainObject(ref)) return null;
  const tx = canonicalTxHash(ref.tx_hash);
  const idx = canonicalLogIndex(ref.log_index);
  if (!tx || idx == null) return null;
  return `${tx}:${idx}`;
}

function compareChainOrder(a, b) {
  const blockA = Number(a.block_number);
  const blockB = Number(b.block_number);
  if (blockA !== blockB) return blockA - blockB;
  return Number(a.log_index) - Number(b.log_index);
}

/**
 * Re-sum verified reversal/shortfall amounts. Stored remaining_owed never wins
 * when it disagrees with the re-sum.
 */
export function resumsReversalChain(rows, originalAmount) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.schema === REVERSAL_SCHEMA)
    .slice()
    .sort(compareChainOrder);
  let summed = 0n;
  const flags = [];
  const counted = [];
  const seenSettlement = new Set();
  for (const row of list) {
    const amount = canonicalAmount(row.amount);
    if (amount == null || amount === '0') continue;
    const settlementKey = `${canonicalTxHash(row.tx_hash) || ''}:${canonicalLogIndex(row.log_index) ?? ''}`;
    if (seenSettlement.has(settlementKey)) continue;
    seenSettlement.add(settlementKey);
    summed += BigInt(amount);
    counted.push(rowDigestOf(row));
    const original = canonicalAmount(originalAmount) || '0';
    const remaining = BigInt(original) > summed ? (BigInt(original) - summed).toString() : '0';
    if (row.remaining_owed != null && canonicalAmount(row.remaining_owed) !== remaining) {
      flags.push({
        row_digest: rowDigestOf(row),
        stored_remaining_owed: String(row.remaining_owed),
        resum_remaining_owed: remaining,
      });
    }
  }
  const original = canonicalAmount(originalAmount) || '0';
  const remaining = BigInt(original) > summed ? (BigInt(original) - summed).toString() : '0';
  return {
    verified_sum: summed.toString(),
    remaining_owed: remaining,
    remaining_owed_mismatch: flags.length > 0,
    remaining_owed_flags: flags,
    counted_row_digests: counted,
    ordered: list,
  };
}

function latestResolution(rows, disputeDigest) {
  const want = canonicalHex32(disputeDigest);
  const list = (Array.isArray(rows) ? rows : []).filter((row) => (
    row?.schema === RESOLUTION_SCHEMA && canonicalHex32(row.points_to) === want
  ));
  return list.length ? list[list.length - 1] : null;
}

/**
 * Pure head-to-tail state evaluator. Never writes a timeout row.
 *
 * @param {object[]} rows
 * @param {{
 *   receipt_ref?: string,
 *   payment_ref?: object,
 *   offer_window_s?: number|null,
 *   payment_block?: { number: number, hash: string, timestamp: number },
 *   finalized_block?: { number: number, hash: string, timestamp: number },
 *   original_amount?: string,
 * }} ctx
 */
export function evaluateAcceptanceState(rows, ctx = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const receiptRef = ctx.receipt_ref ? canonicalHex32(ctx.receipt_ref) : null;
  const payment = ctx.payment_ref ? canonicalPaymentRef(ctx.payment_ref) : null;
  const related = list.filter((row) => {
    if (receiptRef && canonicalHex32(row.receipt_ref) === receiptRef) return true;
    if (payment && paymentKey(row) === `${payment.tx_hash}:${payment.log_index}`) return true;
    if (row.schema === RESOLUTION_SCHEMA || row.schema === REVERSAL_SCHEMA) {
      const target = findRowByDigest(list, row.points_to);
      if (!target) return false;
      if (receiptRef && canonicalHex32(target.receipt_ref) === receiptRef) return true;
      if (payment && paymentKey(target) === `${payment.tx_hash}:${payment.log_index}`) return true;
      if (target.schema === DISPUTE_SCHEMA || target.schema === ACCEPTANCE_SCHEMA) {
        if (receiptRef && canonicalHex32(target.receipt_ref) === receiptRef) return true;
      }
    }
    return !receiptRef && !payment;
  });

  const acceptances = related.filter((row) => row.schema === ACCEPTANCE_SCHEMA);
  const disputes = related.filter((row) => row.schema === DISPUTE_SCHEMA);
  const reversals = related.filter((row) => row.schema === REVERSAL_SCHEMA);
  const acceptance = acceptances.length ? acceptances[0] : null;
  const dispute = disputes.length ? disputes[0] : null;
  const disputeOpen = disputes.some((item) => {
    const resolution = latestResolution(list, rowDigestOf(item));
    return !resolution || resolution.resolution !== 'rejected';
  });

  const offerWindow = windowSeconds(ctx.offer_window_s);
  const paymentTs = ctx.payment_block?.timestamp;
  const chainTs = ctx.finalized_block?.timestamp;
  let timedOut = false;
  if (
    offerWindow != null
    && Number.isSafeInteger(paymentTs)
    && Number.isSafeInteger(chainTs)
    && !acceptance
    && disputes.length === 0
  ) {
    const t = paymentTs + offerWindow;
    if (chainTs >= t) timedOut = true;
  }

  const citedOriginal = canonicalAmount(ctx.original_amount);
  const resum = resumsReversalChain(
    reversals,
    citedOriginal && citedOriginal !== '0' ? citedOriginal : (acceptance?.amount || citedOriginal || '0'),
  );

  let state = 'unaccepted';
  let label = 'unaccepted';
  if (disputeOpen) {
    state = 'disputed';
    label = 'disputed';
  } else if (acceptance && BigInt(resum.verified_sum || '0') > 0n) {
    state = 'reversed';
    label = 'reversed';
  } else if (acceptance) {
    state = 'accepted';
    label = 'accepted';
  } else if (timedOut) {
    state = 'timed_out_released';
    label = TIMEOUT_LABEL;
  }
  const counted = related.map((row) => rowDigestOf(row));
  const citedPayment = payment || acceptance?.payment_ref || dispute?.payment_ref || null;
  const finality = ctx.finalized_block
    ? { number: ctx.finalized_block.number, hash: ctx.finalized_block.hash }
    : (acceptance?.finalized_block || dispute?.finalized_block || null);

  return {
    state,
    label,
    accepted: state === 'accepted' || state === 'reversed',
    timed_out_released: state === 'timed_out_released',
    disputed: state === 'disputed',
    reversed: state === 'reversed',
    unaccepted: state === 'unaccepted',
    release_stopped: disputeOpen,
    offer_window_s: offerWindow,
    window_mismatch: acceptance?.window_mismatch === true,
    timeout_at: offerWindow != null && Number.isSafeInteger(paymentTs) ? paymentTs + offerWindow : null,
    counted_row_digests: counted,
    payment: citedPayment
      ? { tx_hash: citedPayment.tx_hash, log_index: citedPayment.log_index }
      : null,
    finality_block: finality,
    remaining_owed: resum.remaining_owed,
    remaining_owed_mismatch: resum.remaining_owed_mismatch,
    remaining_owed_flags: resum.remaining_owed_flags,
    verified_reversal_sum: resum.verified_sum,
  };
}

export function summarizeAcceptanceRows(rows, evaluations = []) {
  const list = Array.isArray(rows) ? rows : [];
  const evals = Array.isArray(evaluations) ? evaluations : [];
  const counts = {
    accepted: 0,
    timed_out_released: 0,
    unaccepted: 0,
    disputed: 0,
    reversed: 0,
  };
  for (const item of evals) {
    if (counts[item.state] != null) counts[item.state] += 1;
  }
  return {
    row_count: list.length,
    ...counts,
    evaluations: evals,
  };
}

export function stripPrivateAcceptanceFields(value) {
  if (Array.isArray(value)) return value.map(stripPrivateAcceptanceFields);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (STRIP_KEYS.has(key)) continue;
    out[key] = stripPrivateAcceptanceFields(child);
  }
  return out;
}

export function projectAcceptanceRow(row) {
  if (!isPlainObject(row)) return null;
  const projected = stripPrivateAcceptanceFields({ ...row });
  delete projected.receipt_jws;
  return projected;
}

export function projectAcceptanceBookFields(rows, summary) {
  const list = Array.isArray(rows) ? rows : [];
  return {
    acceptance_summary: stripPrivateAcceptanceFields(summary || summarizeAcceptanceRows(list)),
    acceptance_rows: list.map(projectAcceptanceRow).filter(Boolean),
  };
}

export function publicErrorBody(error) {
  return { error, code: error };
}
