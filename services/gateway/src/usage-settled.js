/**
 * UsageSettled — append-only record of collected USDC receipts.
 *
 * Dedup on payment.ref and task_id. Demo / unmetered / collected:false
 * write nothing. Collected /v1 and /a2a-message settles append here
 * immediately (hub, model, amount + bookable agent_id) — do not wait
 * for POST /v1/agents/register.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import logger from './logger.js';
import { persistFailed } from './persist-error.js';
import { paymentRefIndexKey } from './payment-ref.js';
import { canonicalAuthNonce } from './x402-chain.js';
import { batchTxSettlementEnabled } from './x402-flags.js';
import { bookFulfillmentRowOf } from './fulfillment-receipt.js';
import { bookRowHash, signBookSeq, signBookSeqSync, analyzeSeq } from './book-seq.js';
import { actOf } from './book-act.js';
import { refusalAnchorOrUnavailable } from './refusal-anchor.js';
import { issueRefusalReceipt } from './refusal-receipt.js';
import { bodyCommitmentHex, claimIdempotency, isRequestBindingError, requestDigest, requestSalt, refusalMatchesRequest, saltReceiptId, saltRecoverable } from './request-binding.js';
import { scrubLedgerRow } from './v11-seal.js';
import { mapGetByTaskId, mapHasByTaskId } from './receipt-task-id.js';
import { summarizeSupersession, supersessionForRow } from './supersession-fork.js';
import {
  ClaimSettlementStore,
  shouldCloseClaim,
  CLAIM_ALREADY_SETTLED,
} from './claim-settlement.js';

export { CLAIM_ALREADY_SETTLED };

/** Optional async hook when a new book row is indexed (not on load/replay). */
let bookRowWrittenHook = null;
export function setBookRowWrittenHook(fn) {
  bookRowWrittenHook = typeof fn === 'function' ? fn : null;
}
/** Test only: the hook createApp installed. */
export function _bookRowWrittenHookForTest() {
  return bookRowWrittenHook;
}

/**
 * After a new book row is indexed (and the merkle hook has appended the leaf).
 * Receives the receipt object that was appended, so a v9 signature can bind
 * the prefix root that now includes that leaf.
 */
let receiptBoundHook = null;
export function setReceiptBoundHook(fn) {
  receiptBoundHook = typeof fn === 'function' ? fn : null;
}

function emitBookRowWritten(entry) {
  if (bookRowWrittenHook) {
    try {
      bookRowWrittenHook(entry);
    } catch (err) {
      logger.warn({ err: err.message, taskId: entry?.task_id }, 'book row written hook failed');
    }
  }
}

function emitReceiptBound(receipt, entry) {
  if (!receiptBoundHook) return;
  try {
    receiptBoundHook(receipt, entry);
  } catch (err) {
    logger.warn({ err: err.message, taskId: entry?.task_id }, 'receipt bound hook failed');
  }
}

const UNMETERED_RAILS = new Set(['unmetered', 'demo', 'free']);

/** Book/export evidence — never treat missing possession proof as zero payment. */
export const BOOK_EVIDENCE = {
  COLLECTED: 'collected',
  /** On-chain verified spend recorded via POST book/ingest — Chit did not execute the hop. */
  FOREIGN_INGEST: 'foreign_ingest',
  RECORDED_BY_SETTLE: 'RECORDED_BY_SETTLE',
  ARRIVAL_UNVERIFIED: 'ARRIVAL_UNVERIFIED',
  INFLOW_CLAIMED: 'inflow_claimed',
  UNVERIFIED: 'UNVERIFIED',
  POLICY_BLOCKED: 'policy_blocked',
  /** A2A escrow / machine dispute phase row — exportable, non-spend. */
  A2A_ESCROW: 'a2a_escrow',
  /**
   * Board stamp ($0.002). On the book, not debited from prepaid budget.
   * board_bid, board_pick, and board_close are the bid-board book rows.
   */
  BOARD_STAMP: 'board_stamp',
  /** Board publish / takedown audit. Non-spend. The note stays on the board store. */
  BOARD_POST: 'board_post',
  /** Board comment audit. Non-spend. The text stays on the board store. */
  BOARD_COMMENT: 'board_comment',
  /** Ops hide (and later ops actions). Audit only. */
  BOARD_OPS: 'board_ops',
  /** Bid stamp's sibling audit row. Non-spend. */
  BOARD_BID: 'board_bid',
  /** Poster awarded a bid. Free. Non-spend. */
  BOARD_PICK: 'board_pick',
  /** Payout receipt landed on a book. The USDC moved payee-direct, so it is not prepaid spend. */
  BOARD_CLOSE: 'board_close',
  /** Settled USDC, nothing served. Visible on the book; excluded from spend totals. */
  REFUND_OWED: 'refund_owed',
  /**
   * The $0.002 ingest stamp. Its own row so the stamp tx is signed with the
   * book id. Not prepaid spend.
   */
  INGEST_STAMP: 'ingest_stamp',
  /** OpenRouter Broadcast report. Visible on the book; Chit did not settle it. */
  OPENROUTER_REPORTED: 'openrouter_reported',
  /** Sidecar report. Side-store only; never a signed x402 total for Chit402. */
  SIDECAR_REPORTED: 'sidecar_reported',
  /** Off-chain voucher claim. Side-store only; never a signed x402 total. */
  VOUCHER_CHANNEL_UNSETTLED: 'voucher_channel_unsettled',
  /** On-chain voucher-channel sweep. Side-store only until settled_delta is reconciled. */
  VOUCHER_CHANNEL_SWEPT: 'voucher_channel_swept',
};

/** Arrival sub-state on settle-time rows (recorder ≠ arrival). */
export const ARRIVAL_STATUS = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  UNVERIFIED: 'unverified',
};

/** Treasury settlement outcome on collect / register replay. */
export const SETTLEMENT_STATUS = {
  SETTLED: 'settled',
  IDEMPOTENT_REPLAY: 'idempotent_replay',
};

/**
 * Record an idempotent replay audit event on the canonical ledger row.
 * Does not double-count amounts — replay_events are evidence only.
 * @param {object} entry — existing ledger row (mutated in place)
 */
export function noteIdempotentReplay(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  if (!Array.isArray(entry.replay_events)) entry.replay_events = [];
  entry.replay_events.push({
    at: new Date().toISOString(),
    settlement_status: SETTLEMENT_STATUS.IDEMPOTENT_REPLAY,
    replay_of: entry.task_id,
  });
  return entry;
}

/**
 * True when a ledger row carries ingress / arrival evidence.
 * @param {object} entry
 */
export function hasArrivalEvidence(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.arrival_status === ARRIVAL_STATUS.CONFIRMED) return true;
  const ingress = entry.ingress_receipt;
  if (!ingress || typeof ingress !== 'object') return false;
  const ref = ingress.ref != null ? String(ingress.ref).trim() : '';
  return !!ref;
}

/**
 * Derive export evidence for one ledger row.
 * Recorder-accepted-by-cutoff ≠ arrival-complete — silence must not read as exclusion.
 * @param {object} entry
 * @returns {string}
 */
export function deriveEvidence(entry) {
  if (!entry || typeof entry !== 'object') return BOOK_EVIDENCE.UNVERIFIED;
  if (entry.refund_status === 'owed' || entry.evidence === BOOK_EVIDENCE.REFUND_OWED) {
    return BOOK_EVIDENCE.REFUND_OWED;
  }
  if (entry.event === 'inflow_correction' || entry.evidence === 'inflow_correction') {
    return 'inflow_correction';
  }
  if (entry.event === 'policy_blocked' || entry.evidence === BOOK_EVIDENCE.POLICY_BLOCKED) {
    return BOOK_EVIDENCE.POLICY_BLOCKED;
  }
  if (entry.event === 'a2a_escrow' || entry.evidence === BOOK_EVIDENCE.A2A_ESCROW) {
    return BOOK_EVIDENCE.A2A_ESCROW;
  }
  if (entry.event === 'ingest_stamp' || entry.evidence === BOOK_EVIDENCE.INGEST_STAMP) {
    return BOOK_EVIDENCE.INGEST_STAMP;
  }
  if (entry.event === 'board_stamp' || entry.evidence === BOOK_EVIDENCE.BOARD_STAMP) {
    return BOOK_EVIDENCE.BOARD_STAMP;
  }
  if (entry.event === 'board_post' || entry.evidence === BOOK_EVIDENCE.BOARD_POST) {
    return BOOK_EVIDENCE.BOARD_POST;
  }
  if (entry.event === 'board_comment' || entry.evidence === BOOK_EVIDENCE.BOARD_COMMENT) {
    return BOOK_EVIDENCE.BOARD_COMMENT;
  }
  if (entry.event === 'board_ops' || entry.evidence === BOOK_EVIDENCE.BOARD_OPS) {
    return BOOK_EVIDENCE.BOARD_OPS;
  }
  if (entry.event === 'board_bid' || entry.evidence === BOOK_EVIDENCE.BOARD_BID) {
    return BOOK_EVIDENCE.BOARD_BID;
  }
  if (entry.event === 'board_pick' || entry.evidence === BOOK_EVIDENCE.BOARD_PICK) {
    return BOOK_EVIDENCE.BOARD_PICK;
  }
  if (entry.event === 'board_close' || entry.evidence === BOOK_EVIDENCE.BOARD_CLOSE) {
    return BOOK_EVIDENCE.BOARD_CLOSE;
  }
  if (entry.evidence === BOOK_EVIDENCE.UNVERIFIED) {
    return BOOK_EVIDENCE.UNVERIFIED;
  }
  if (entry.evidence === BOOK_EVIDENCE.SIDECAR_REPORTED
    || entry.source === 'sidecar') {
    return BOOK_EVIDENCE.SIDECAR_REPORTED;
  }
  if (entry.evidence === BOOK_EVIDENCE.OPENROUTER_REPORTED
    || entry.source === 'openrouter_broadcast'
    || String(entry.rail || '').toLowerCase() === 'reported') {
    return BOOK_EVIDENCE.OPENROUTER_REPORTED;
  }
  if (entry.evidence === BOOK_EVIDENCE.FOREIGN_INGEST || entry.source === 'foreign_ingest') {
    return BOOK_EVIDENCE.FOREIGN_INGEST;
  }
  if (entry.evidence === BOOK_EVIDENCE.VOUCHER_CHANNEL_UNSETTLED
    || entry.kind === 'voucher_claim') {
    return BOOK_EVIDENCE.VOUCHER_CHANNEL_UNSETTLED;
  }
  if (entry.evidence === BOOK_EVIDENCE.VOUCHER_CHANNEL_SWEPT
    || entry.kind === 'channel_sweep') {
    return BOOK_EVIDENCE.VOUCHER_CHANNEL_SWEPT;
  }
  if (entry.inflow_claim && typeof entry.inflow_claim === 'object') {
    return BOOK_EVIDENCE.INFLOW_CLAIMED;
  }
  const ref = entry.payment_ref != null ? String(entry.payment_ref).trim() : '';
  if (!ref) return BOOK_EVIDENCE.UNVERIFIED;
  const amount = entry.amount;
  if (amount == null || String(amount).trim() === '') return BOOK_EVIDENCE.UNVERIFIED;
  if (hasArrivalEvidence(entry)) return BOOK_EVIDENCE.COLLECTED;
  // A paid call that already finished is collected even when the row was
  // left as arrival-pending. Chit never writes a separate ingress receipt.
  if (entry.recorded_by === 'settle' && entry.fulfillment_closed === true) {
    return BOOK_EVIDENCE.COLLECTED;
  }
  if (entry.arrival_status === ARRIVAL_STATUS.UNVERIFIED) {
    return BOOK_EVIDENCE.ARRIVAL_UNVERIFIED;
  }
  if (entry.recorded_by === 'settle') {
    return BOOK_EVIDENCE.RECORDED_BY_SETTLE;
  }
  return BOOK_EVIDENCE.COLLECTED;
}

/** True when a row may be summed in cap/totals (proven collected USDC). */
export function entryQualifiesForTotals(entry) {
  const evidence = deriveEvidence(entry);
  if (evidence === BOOK_EVIDENCE.INFLOW_CLAIMED) {
    const rail = String(entry.rail || 'usdc').toLowerCase();
    if (UNMETERED_RAILS.has(rail)) return false;
    return entry.collected === true;
  }
  if (evidence !== BOOK_EVIDENCE.COLLECTED && evidence !== BOOK_EVIDENCE.FOREIGN_INGEST) {
    return false;
  }
  const rail = String(entry.rail || '').toLowerCase();
  if (UNMETERED_RAILS.has(rail)) return false;
  return entry.collected === true;
}

/**
 * True when a row counts toward prepaid_ceiling / daily / hourly caps.
 * Nano raw is not USDC atomic — summing it would exhaust any ceiling — so
 * a nano row is recorded on the book and omitted from the USDC spent total.
 */
export function entryQualifiesForCap(entry) {
  const railEarly = String(entry?.rail || '').toLowerCase();
  if (railEarly === 'nano' || railEarly === 'reported') return false;
  const evidence = deriveEvidence(entry);
  if (evidence === BOOK_EVIDENCE.POLICY_BLOCKED || evidence === BOOK_EVIDENCE.UNVERIFIED
    || evidence === BOOK_EVIDENCE.A2A_ESCROW || evidence === BOOK_EVIDENCE.REFUND_OWED
    || evidence === BOOK_EVIDENCE.OPENROUTER_REPORTED
    || evidence === BOOK_EVIDENCE.SIDECAR_REPORTED
    || evidence === BOOK_EVIDENCE.INGEST_STAMP
    || evidence === BOOK_EVIDENCE.BOARD_STAMP
    || evidence === BOOK_EVIDENCE.BOARD_POST
    || evidence === BOOK_EVIDENCE.BOARD_COMMENT
    || evidence === BOOK_EVIDENCE.BOARD_OPS
    || evidence === BOOK_EVIDENCE.BOARD_BID
    || evidence === BOOK_EVIDENCE.BOARD_PICK
    || evidence === BOOK_EVIDENCE.BOARD_CLOSE
    || evidence === BOOK_EVIDENCE.VOUCHER_CHANNEL_UNSETTLED
    || evidence === BOOK_EVIDENCE.VOUCHER_CHANNEL_SWEPT) {
    return false;
  }
  if (evidence === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED) return false;
  if (evidence === BOOK_EVIDENCE.INFLOW_CLAIMED || evidence === BOOK_EVIDENCE.COLLECTED
    || evidence === BOOK_EVIDENCE.FOREIGN_INGEST
    || evidence === BOOK_EVIDENCE.RECORDED_BY_SETTLE) {
    const rail = String(entry.rail || 'usdc').toLowerCase();
    if (UNMETERED_RAILS.has(rail)) return false;
    return entry.collected === true;
  }
  return false;
}

export const BOOK_DEFAULT_LIMIT = 50;
export const BOOK_MAX_LIMIT = 200;

/** Default 50, hard max 200. Non-positive / non-numeric → default. */
export function clampBookLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return BOOK_DEFAULT_LIMIT;
  return Math.min(Math.floor(n), BOOK_MAX_LIMIT);
}

function amountOf(payment) {
  if (payment.gross_amount != null && payment.gross_amount !== '') {
    return String(payment.gross_amount);
  }
  if (payment.net_amount != null && payment.net_amount !== '') {
    return String(payment.net_amount);
  }
  return null;
}

/**
 * True when a ledger row is shown on the possession book and on exports.
 * Demo, unmetered, and collected:false spend rows stay off the book.
 * Policy blocks, inflow, refunds, board, and A2A rows stay on.
 * @param {object} entry
 */
export function entryVisibleOnBook(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.event === 'inflow_correction' || deriveEvidence(entry) === 'inflow_correction') return true;
  if (entry.event === 'policy_blocked' || deriveEvidence(entry) === BOOK_EVIDENCE.POLICY_BLOCKED) return true;
  if (entry.event === 'a2a_escrow' || deriveEvidence(entry) === BOOK_EVIDENCE.A2A_ESCROW) return true;
  const boardEvidence = deriveEvidence(entry);
  if (boardEvidence === BOOK_EVIDENCE.INGEST_STAMP) return true;
  if (boardEvidence === BOOK_EVIDENCE.BOARD_STAMP
    || boardEvidence === BOOK_EVIDENCE.BOARD_POST
    || boardEvidence === BOOK_EVIDENCE.BOARD_COMMENT
    || boardEvidence === BOOK_EVIDENCE.BOARD_OPS
    || boardEvidence === BOOK_EVIDENCE.BOARD_BID
    || boardEvidence === BOOK_EVIDENCE.BOARD_PICK
    || boardEvidence === BOOK_EVIDENCE.BOARD_CLOSE) return true;
  if (deriveEvidence(entry) === BOOK_EVIDENCE.UNVERIFIED) return true;
  if (deriveEvidence(entry) === BOOK_EVIDENCE.RECORDED_BY_SETTLE
    || deriveEvidence(entry) === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED
    || deriveEvidence(entry) === BOOK_EVIDENCE.INFLOW_CLAIMED
    || deriveEvidence(entry) === BOOK_EVIDENCE.REFUND_OWED
    || deriveEvidence(entry) === BOOK_EVIDENCE.OPENROUTER_REPORTED
    || deriveEvidence(entry) === BOOK_EVIDENCE.SIDECAR_REPORTED) return true;
  if (entry.collected !== true) return false;
  const rail = String(entry.rail || '').toLowerCase();
  if (UNMETERED_RAILS.has(rail)) return false;
  return true;
}

/** Hub for the book: explicit route.hub, else model prefix, else provider. */
export function hubOf(route = {}) {
  if (route.hub) return String(route.hub);
  const model = route.model != null ? String(route.model) : '';
  if (model.includes('/')) return model.split('/')[0] || null;
  if (route.provider) return String(route.provider);
  return null;
}

/**
 * True only for a collected USDC (or Solana USDC) receipt that may be ledgered.
 * @param {object} receipt
 */
export function receiptQualifiesForLedger(receipt) {
  if (!receipt || typeof receipt !== 'object') {
    return { ok: false, reason: 'receipt required' };
  }
  const payment = receipt.payment || {};
  const rail = String(payment.rail || '').toLowerCase();
  const reported = rail === 'reported'
    || receipt.source === 'openrouter_broadcast'
    || receipt.kind === 'openrouter_broadcast';
  if (UNMETERED_RAILS.has(rail)) {
    return { ok: false, reason: 'demo/unmetered receipt does not qualify' };
  }
  if (!reported && payment.collected !== true) {
    return { ok: false, reason: 'receipt is not collected' };
  }
  if (!payment.ref) {
    return { ok: false, reason: 'payment.ref required' };
  }
  if (!receipt.task_id) {
    return { ok: false, reason: 'task_id required' };
  }
  if (reported) {
    if (rail !== 'reported') {
      return { ok: false, reason: 'openrouter broadcast requires payment.rail reported' };
    }
    return { ok: true };
  }
  if (rail && rail !== 'usdc' && rail !== 'solana' && !rail.startsWith('solana') && rail !== 'nano') {
    return { ok: false, reason: `rail ${rail} does not qualify` };
  }
  return { ok: true };
}

function receiptLookupChain(chain) {
  if (chain == null || chain === '') return null;
  const raw = Array.isArray(chain) ? chain[0] : chain;
  const n = String(raw ?? '').trim().toLowerCase();
  if (!n) return null;
  if (n === 'eip155:8453' || n === 'base') return 'base';
  if (n === 'eip155:84532' || n === 'base-sepolia') return 'base-sepolia';
  return n;
}

function hexPaymentId(id) {
  if (typeof id !== 'string' || !/^0x[0-9a-fA-F]+$/i.test(id)) return null;
  return `0x${id.slice(2).toLowerCase()}`;
}

function splitPaymentRef(ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const colon = raw.indexOf(':');
  const hasPrefix = colon > 0 && colon < raw.length - 1;
  const chain = hasPrefix ? raw.slice(0, colon).toLowerCase() : null;
  const id = hasPrefix ? raw.slice(colon + 1) : raw;
  return { chain, id, idLower: hexPaymentId(id), raw };
}

function samePaymentId(a, b) {
  if (a === b) return true;
  const left = hexPaymentId(a);
  const right = hexPaymentId(b);
  return left != null && left === right;
}

/**
 * Append-only state updates. A later change to a book row is a new line in
 * the same file. The original row line is never rewritten. Replay applies
 * the allowlist after every row is indexed and signed.
 */
const STATE_UPDATE_ENVELOPE = new Set(['record_kind', 'v', 'task_id', 'at', 'set']);
const STATE_UPDATE_DIGIT = /^\d{1,40}$/;
const STATE_UPDATE_TEXT = /^[^\n\r]{1,300}$/;
const PHASE2_EVIDENCE = new Set([
  BOOK_EVIDENCE.COLLECTED,
  BOOK_EVIDENCE.RECORDED_BY_SETTLE,
  BOOK_EVIDENCE.ARRIVAL_UNVERIFIED,
]);
const ARRIVAL_STATUS_VALUES = new Set(Object.values(ARRIVAL_STATUS));

function entryIsRefundOwed(entry) {
  return entry?.refund_status === 'owed' || entry?.evidence === BOOK_EVIDENCE.REFUND_OWED;
}

function stateUpdateText(value) {
  return typeof value === 'string' && STATE_UPDATE_TEXT.test(value);
}

function stateUpdateDigit(value) {
  return typeof value === 'string' && STATE_UPDATE_DIGIT.test(value) ? value : null;
}

/** True when a model or hub string is one replay will keep. */
export function bookStateTextOk(value) {
  return stateUpdateText(value);
}

function jsonByteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Infinity;
  }
}

/** Plain JSON object, bounded, no array. Invalid values are dropped, not coerced. */
function stateUpdateObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (jsonByteLength(value) > 4096) return null;
  return value;
}

/**
 * Cap bound for a refund amount. A row that carries settled_amount uses that
 * digit string. Otherwise the bound is the row amount. A missing bound keeps
 * a valid digit string.
 */
function refundCapBound(entry) {
  const settled = entry && entry.settled_amount != null ? String(entry.settled_amount) : '';
  if (STATE_UPDATE_DIGIT.test(settled)) return settled;
  const current = entry && entry.amount != null ? String(entry.amount) : '';
  if (STATE_UPDATE_DIGIT.test(current)) return current;
  return null;
}

/**
 * A refund amount is a digit string no larger than the cap bound.
 * Anything else is dropped. When the amount is cut, excess is the digit-string
 * difference. A missing bound keeps a valid digit string.
 * @returns {{ amount: string, excess: string|null }|null}
 */
function measureRefundCap(entry, amount) {
  if (typeof amount !== 'string' || !STATE_UPDATE_DIGIT.test(amount)) return null;
  const bound = refundCapBound(entry);
  if (bound != null) {
    try {
      if (BigInt(amount) > BigInt(bound)) {
        return {
          amount: bound,
          excess: (BigInt(amount) - BigInt(bound)).toString(),
        };
      }
    } catch {
      return null;
    }
  }
  return { amount, excess: null };
}

function capRefundDigits(entry, amount) {
  const measured = measureRefundCap(entry, amount);
  return measured ? measured.amount : null;
}

/**
 * Apply one allowlisted set onto a row already in memory.
 * An invalid value for an allowed key drops that key. Unknown keys are ignored.
 * collected:true is never applied. evidence "collected" is not applied over a refund-owed row.
 * @param {object} entry
 * @param {object} set
 */
export function applyStateUpdateSet(entry, set) {
  if (!entry || typeof entry !== 'object' || !set || typeof set !== 'object' || Array.isArray(set)) return;
  if (typeof set.settled_amount === 'string' && STATE_UPDATE_DIGIT.test(set.settled_amount)) {
    entry.settled_amount = set.settled_amount;
  }
  if (set.refund_status === 'owed') entry.refund_status = 'owed';
  // collected:false applies only together with refund_status owed.
  // collected:true is outside the allowlist and is dropped.
  if (set.collected === false && set.refund_status === 'owed') entry.collected = false;
  if (set.evidence === BOOK_EVIDENCE.REFUND_OWED) {
    entry.evidence = BOOK_EVIDENCE.REFUND_OWED;
  } else if (typeof set.evidence === 'string' && PHASE2_EVIDENCE.has(set.evidence)) {
    const refundOwed = entryIsRefundOwed(entry);
    if (!(refundOwed && set.evidence === BOOK_EVIDENCE.COLLECTED)) {
      if (!refundOwed) entry.evidence = set.evidence;
    }
  }
  if (set.refund_status === 'owed') {
    const capped = capRefundDigits(entry, set.amount);
    if (capped != null) entry.amount = capped;
  }
  if (set.refund && typeof set.refund === 'object' && !Array.isArray(set.refund) && set.refund.refund_status === 'owed') {
    const refund = { refund_status: 'owed', amount: null, payer: null, payment_ref: null };
    const refundAmount = capRefundDigits(entry, set.refund.amount);
    if (refundAmount != null) refund.amount = refundAmount;
    else if (set.refund.amount == null) refund.amount = null;
    if (stateUpdateText(set.refund.payer)) refund.payer = set.refund.payer;
    else if (set.refund.payer == null) refund.payer = null;
    if (stateUpdateText(set.refund.payment_ref)) refund.payment_ref = set.refund.payment_ref;
    else if (set.refund.payment_ref == null) refund.payment_ref = null;
    const cappedExcess = stateUpdateDigit(set.refund.capped_excess_amount)
      || stateUpdateDigit(set.refund.excess_amount);
    if (cappedExcess) refund.capped_excess_amount = cappedExcess;
    if (stateUpdateText(set.refund.reason)) refund.reason = set.refund.reason;
    entry.refund = refund;
  }
  // A later update must not replace the payer already on the row.
  if (stateUpdateText(set.payer) && !entry.payer) entry.payer = set.payer;
  if (stateUpdateText(set.payment_ref) && !entry.payment_ref) entry.payment_ref = set.payment_ref;
  if (stateUpdateText(set.model)) entry.model = set.model;
  if (stateUpdateText(set.hub)) entry.hub = set.hub;
  if (set.fulfillment_closed === true) entry.fulfillment_closed = true;
  if (typeof set.arrival_status === 'string' && ARRIVAL_STATUS_VALUES.has(set.arrival_status)) {
    entry.arrival_status = set.arrival_status;
  }
  if (set.recorded_by === 'settle') entry.recorded_by = 'settle';
  const commitment = stateUpdateObject(set.issuance_commitment);
  if (commitment) entry.issuance_commitment = commitment;
  else if (stateUpdateText(set.issuance_commitment)) entry.issuance_commitment = set.issuance_commitment;
  const dispute = stateUpdateObject(set.dispute_window);
  if (dispute) entry.dispute_window = dispute;
  else if (stateUpdateText(set.dispute_window)) entry.dispute_window = set.dispute_window;
  if (set.receipt_track === 'v13') entry.receipt_track = 'v13';
}

function readStateUpdate(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.record_kind !== 'state_update') return null;
  for (const key of Object.keys(row)) {
    if (!STATE_UPDATE_ENVELOPE.has(key)) return null;
  }
  if (row.v !== 1) return null;
  if (typeof row.task_id !== 'string' || row.task_id.length < 1 || row.task_id.length > 200) return null;
  if (typeof row.at !== 'string' || row.at.length < 1 || row.at.length > 40) return null;
  if (!row.set || typeof row.set !== 'object' || Array.isArray(row.set)) return null;
  return { taskId: row.task_id, set: row.set };
}

function refundUpdateSet(entry, { amount = null, payer = null, paymentRef = null, reason = null } = {}) {
  const nextAmount = amount != null && String(amount) !== '' ? String(amount) : null;
  const measured = measureRefundCap(entry, nextAmount);
  const cappedAmount = measured ? measured.amount : null;
  const refund = {
    refund_status: 'owed',
    amount: cappedAmount != null ? cappedAmount : (entry.amount ?? null),
    payer: payer || entry.payer || null,
    payment_ref: entry.payment_ref || (paymentRef != null ? String(paymentRef) : null),
  };
  if (measured && measured.excess) refund.capped_excess_amount = measured.excess;
  if (stateUpdateText(reason)) refund.reason = reason;
  const set = {
    refund_status: 'owed',
    collected: false,
    evidence: BOOK_EVIDENCE.REFUND_OWED,
    refund,
  };
  if (cappedAmount != null) set.amount = cappedAmount;
  if (payer && !entry.payer) set.payer = String(payer);
  if (paymentRef && !entry.payment_ref) set.payment_ref = String(paymentRef);
  return set;
}

function settleMarkerSet({ issuanceCommitment, disputeWindow, receiptTrack } = {}) {
  const set = {
    recorded_by: 'settle',
    evidence: BOOK_EVIDENCE.RECORDED_BY_SETTLE,
    arrival_status: ARRIVAL_STATUS.PENDING,
  };
  if (issuanceCommitment) set.issuance_commitment = issuanceCommitment;
  if (disputeWindow) set.dispute_window = disputeWindow;
  if (receiptTrack === 'v13') set.receipt_track = 'v13';
  return set;
}

function closeUpdateSet(entry) {
  const set = { fulfillment_closed: true };
  const refundOwed = entryIsRefundOwed(entry);
  if (!refundOwed) {
    set.arrival_status = ARRIVAL_STATUS.CONFIRMED;
    set.evidence = BOOK_EVIDENCE.COLLECTED;
  }
  return set;
}

/**
 * Index a payment ref that was not on the row when it was first remembered.
 * Same keys as the load-time index: normalized key, then the raw string.
 * A ref already pointing at another row is left on that row.
 * @param {{ byRef?: Map<string, object>, _indexingLoad?: boolean, refCollisionCount?: number, _noteFork?: Function }} ledger
 * @param {object} row
 */
function bookAuthNonce(value) {
  if (typeof value !== 'string') return null;
  const prefixed = /^[0-9a-fA-F]{64}$/.test(value) ? `0x${value}` : value;
  return canonicalAuthNonce(prefixed);
}

function rowBookNonce(row) {
  return bookAuthNonce(row?.auth_nonce);
}

function bookSafeIndex(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Composite Solana spend suffix `ix:<n>` or `ix:<n>:<inner>`, or null. */
export function instructionSpendKey(instructionIndex, innerInstructionIndex = null) {
  const ix = bookSafeIndex(instructionIndex);
  if (ix == null) return null;
  if (innerInstructionIndex == null || innerInstructionIndex === '') return `ix:${ix}`;
  const inner = bookSafeIndex(innerInstructionIndex);
  if (inner == null) return null;
  return `ix:${ix}:${inner}`;
}

function rowInstructionSpend(row) {
  return instructionSpendKey(row?.instruction_index, row?.inner_instruction_index);
}

function rowBookSpend(row) {
  return rowBookNonce(row) || rowInstructionSpend(row);
}

function receiptBookNonce(receipt) {
  const paymentNonce = batchTxSettlementEnabled()
    ? bookAuthNonce(receipt?.payment?.auth_nonce)
    : null;
  return paymentNonce || bookAuthNonce(receipt?.auth_nonce);
}

function receiptInstructionSpend(receipt) {
  const fromPayment = instructionSpendKey(
    receipt?.payment?.instruction_index,
    receipt?.payment?.inner_instruction_index,
  );
  if (fromPayment) return fromPayment;
  return instructionSpendKey(receipt?.instruction_index, receipt?.inner_instruction_index);
}

function receiptBookSpend(receipt) {
  return receiptBookNonce(receipt) || receiptInstructionSpend(receipt);
}

function bookSpendKey(value) {
  if (value == null || value === '') return null;
  const nonce = bookAuthNonce(value);
  if (nonce) return nonce;
  if (typeof value !== 'string') return null;
  return /^ix:(?:0|[1-9][0-9]*)(?::(?:0|[1-9][0-9]*))?$/.test(value) ? value : null;
}

function paymentRefNonceKey(refKey, nonce) {
  return nonce ? `${refKey}|${nonce}` : refKey;
}

function paymentRefConflict(prior, row) {
  if (!prior || prior === row) return false;
  const a = rowBookSpend(prior);
  const b = rowBookSpend(row);
  if (a && b && a !== b) return false;
  return true;
}

function paymentRefPrior(byRef, key, nonce) {
  if (!byRef) return null;
  const keyed = byRef.get(paymentRefNonceKey(key, nonce));
  if (keyed) return keyed;
  if (!nonce) return byRef.get(key) || null;
  const bare = byRef.get(key);
  if (bare && !rowBookSpend(bare)) return bare;
  return null;
}

function remainingPaymentRefRow(entries, key, raw, skip) {
  const list = Array.isArray(entries) ? entries : [];
  for (const entry of list) {
    if (!entry || entry === skip || !entry.payment_ref) continue;
    const entryRaw = String(entry.payment_ref);
    const entryKey = paymentRefIndexKey(entryRaw) || entryRaw;
    if (entryKey === key || entryRaw === raw) return entry;
  }
  return null;
}

function indexRowPaymentRef(ledger, row) {
  if (!ledger?.byRef || !row?.payment_ref) return;
  const raw = String(row.payment_ref);
  const norm = paymentRefIndexKey(raw);
  const key = norm || raw;
  const nonce = rowBookSpend(row);
  const indexKey = paymentRefNonceKey(key, nonce);
  const prior = paymentRefPrior(ledger.byRef, key, nonce);
  if (prior && prior !== row && paymentRefConflict(prior, row)) {
    if (ledger._indexingLoad) ledger.refCollisionCount = (ledger.refCollisionCount || 0) + 1;
    if (typeof ledger._noteFork === 'function') {
      ledger._noteFork(row.agent_id, {
        kind: 'duplicate_payment_ref',
        payment_ref: key,
        task_id: row.task_id || null,
      });
    }
  } else if (!ledger.byRef.has(indexKey)) {
    ledger.byRef.set(indexKey, row);
  }
  if (!nonce && !ledger.byRef.has(key)) ledger.byRef.set(key, row);
  if (raw !== key && !ledger.byRef.has(raw)) ledger.byRef.set(raw, row);
  if (nonce) {
    const rawNonce = paymentRefNonceKey(raw, nonce);
    if (!ledger.byRef.has(rawNonce)) ledger.byRef.set(rawNonce, row);
    if (!ledger.byRef.has(key)) ledger.byRef.set(key, row);
  }
}

/**
 * In-memory refund mark. No disk write.
 * Callers use this only after markRefundOwed throws persist_failed, so this
 * process can still return the failure receipt. A restart will not see the
 * mark, because the append did not land.
 * The amount is capped the same way as the line markRefundOwed appends, so
 * this process and a reload of that line show the same owed amount.
 */
export function applyRefundOwedMemory(ledger, { taskId, amount = null, payer = null, paymentRef = null, reason = null } = {}) {
  if (!ledger || typeof ledger.findByTask !== 'function' || !taskId) {
    return { ok: false, reason: 'ledger and taskId required', code: 'invalid_refund' };
  }
  const entry = ledger.findByTask(String(taskId));
  if (!entry) return { ok: false, reason: 'row not found', code: 'not_found' };
  const hadRef = !!entry.payment_ref;
  entry.refund_status = 'owed';
  entry.collected = false;
  entry.evidence = BOOK_EVIDENCE.REFUND_OWED;
  const nextAmount = amount != null && String(amount) !== '' ? String(amount) : null;
  const measured = measureRefundCap(entry, nextAmount);
  const cappedAmount = measured ? measured.amount : null;
  if (cappedAmount != null) entry.amount = cappedAmount;
  if (payer && !entry.payer) entry.payer = payer;
  if (paymentRef && !entry.payment_ref) entry.payment_ref = String(paymentRef);
  if (!hadRef && entry.payment_ref) indexRowPaymentRef(ledger, entry);
  const refund = {
    refund_status: 'owed',
    amount: cappedAmount != null ? cappedAmount : (entry.amount ?? null),
    payer: payer || entry.payer || null,
    payment_ref: entry.payment_ref || (paymentRef != null ? String(paymentRef) : null),
  };
  if (measured && measured.excess) {
    refund.capped_excess_amount = measured.excess;
    noteRefundAmountCapped(entry.payment_ref || (paymentRef != null ? String(paymentRef) : ''));
  }
  if (stateUpdateText(reason)) refund.reason = reason;
  entry.refund = refund;
  return { ok: true, entry };
}

let bookLoadDegraded = false;
let refundPersistFailures = 0;
let refundAmountCapped = 0;

/** `ok` or `degraded`. A failed book load must not look like a clean boot. */
export function bookLoadStatus() {
  return bookLoadDegraded ? 'degraded' : 'ok';
}

/** Count of refund saves that failed to append. The in-memory mark can still stand. */
export function refundPersistFailureCount() {
  return refundPersistFailures;
}

export function noteRefundPersistFailure() {
  refundPersistFailures += 1;
}

/** Count of refund amounts cut down to the cap bound. */
export function refundAmountCappedCount() {
  return refundAmountCapped;
}

function noteRefundAmountCapped(paymentRef) {
  refundAmountCapped += 1;
  const fields = {};
  if (paymentRef != null && String(paymentRef) !== '') {
    fields.payment_ref_hash = crypto.createHash('sha256').update(String(paymentRef)).digest('hex');
  }
  logger.warn(fields, 'refund_amount_capped');
}

/** Test seam. Production boot does not call this. */
export function resetUsageSettledHealthForTest() {
  bookLoadDegraded = false;
  refundPersistFailures = 0;
  refundAmountCapped = 0;
}

function noteBookLoadFailed(err) {
  bookLoadDegraded = true;
  logger.error(
    { err: err && err.message ? err.message : 'load_failed', code: 'book_load_failed' },
    'usage-settled: load failed',
  );
}

/** A line in the middle of the file that does not parse. Boot stays up and says so. */
function noteCorruptBookLine() {
  bookLoadDegraded = true;
  logger.error(
    { code: 'book_load_failed' },
    'usage-settled: corrupt line skipped',
  );
}

/**
 * A book row the loader indexes when task_id is absent.
 * payment_ref, book_chain, or an agent id with a seq.
 * @param {object} value
 */
function knownBookTailShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.payment_ref === 'string' && value.payment_ref.length > 0) return true;
  if (value.book_chain && typeof value.book_chain === 'object' && !Array.isArray(value.book_chain)) return true;
  const id = Number(value.agent_id);
  if (Number.isInteger(id) && id >= 1 && value.seq != null && value.seq !== '') return true;
  return false;
}

/**
 * True when the text is one complete JSON object the loader will keep.
 * An array, number, string, null, fragment, or empty object returns false.
 * A string task_id or a known row shape is required, matching what load indexes.
 */
function lineIsJson(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  try {
    const value = JSON.parse(trimmed);
    return value !== null && typeof value === 'object' && !Array.isArray(value) && (typeof value.task_id === 'string' || knownBookTailShape(value));
  } catch {
    return false;
  }
}

/**
 * A crash can leave the last line without a trailing newline.
 * A complete JSON object is kept: the missing newline is appended.
 * A fragment is dropped back to the previous newline so the next line is not glued on.
 * A file that already ends in a newline is left untouched.
 */
function repairTornTail(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  if (!stat.isFile() || stat.size === 0) return;
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, stat.size - 1);
    if (last[0] === 0x0a) return;
    const buf = Buffer.alloc(stat.size);
    fs.readSync(fd, buf, 0, stat.size, 0);
    const nl = buf.lastIndexOf(0x0a);
    const start = nl < 0 ? 0 : nl + 1;
    if (lineIsJson(buf.subarray(start).toString('utf8'))) {
      fs.writeSync(fd, Buffer.from('\n'), 0, 1, stat.size);
      return;
    }
    fs.ftruncateSync(fd, start);
  } catch {
    // A directory or an unreadable path stays as it is. The append still fails.
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export class UsageSettledLedger {
  /**
   * @param {{ dir?: string|null, persist?: boolean }} [opts]
   */
  constructor({ dir = null, persist = false } = {}) {
    this.dir = persist && dir ? String(dir) : null;
    this.persist = !!this.dir;
    /** @type {object[]} */
    this.entries = [];
    this.byRef = new Map();
    this.refCollisionCount = 0;
    this.byTask = new Map();
    /** refusal_id → ledger row. Public GET /refusal/:id. */
    this.byRefusal = new Map();
    this.claims = new ClaimSettlementStore({
      file: this.dir ? path.join(this.dir, 'claim-settlements.json') : null,
    });
    /** Next seq to assign, per agent_id. */
    this._nextSeq = new Map();
    /** Highest seq seen, per agent_id. The reload tip is this seq, not file order. */
    this._tipSeq = new Map();
    /** Last row hash per agent_id. The hash of the highest seq, not the last line. */
    this._lastRowHash = new Map();
    /** Fork notes that a reload must not resolve by keeping the last line. */
    this._forks = new Map();
    this.ready = Promise.resolve();

    if (this.persist) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch (err) {
        throw err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: mkdir failed');
      }
      this.ready = this._load();
    }
  }

  _file() {
    return path.join(this.dir, 'usage-settled.jsonl');
  }

  async _load() {
    this._indexingLoad = true;
    this.refCollisionCount = 0;
    try {
      const buf = { text: null };
      try {
        const text = fs.readFileSync(this._file(), 'utf8');
        buf.text = text;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      const deferred = [];
      /** @type {Map<string, object[]>} updates held until every row is indexed and signed */
      const pending = new Map();
      let malformed = 0;
      let unknownKind = 0;
      const text = buf.text == null ? '' : buf.text;
      // A trailing line with no newline is kept when it is a JSON object
      // with a string task_id or a known row shape.
      // A fragment, an empty object, or JSON that is not an object, is skipped.
      const torn = text.length > 0 && !text.endsWith('\n');
      const lines = text.split('\n');
      if (torn) {
        const tail = lines.pop();
        if (lineIsJson(tail)) lines.push(tail);
        else malformed += 1;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          malformed += 1;
          noteCorruptBookLine();
          continue;
        }
        if (row && row.record_kind === 'state_update') {
          const update = readStateUpdate(row);
          if (!update) malformed += 1;
          else {
            const list = pending.get(update.taskId) || [];
            list.push(update.set);
            pending.set(update.taskId, list);
          }
          continue;
        }
        if (row && Object.prototype.hasOwnProperty.call(row, 'record_kind') && typeof row.record_kind !== 'string') {
          unknownKind += 1;
          logger.error(
            { code: 'unknown_record_kind' },
            'usage-settled: skipped a line with a non-string record_kind',
          );
          continue;
        }
        if (row && typeof row.record_kind === 'string' && row.record_kind !== 'state_update') {
          unknownKind += 1;
          continue;
        }
        try {
          const id = Number(row?.agent_id);
          const needsSign = Number.isInteger(id) && id >= 1
            && (row.seq == null || row.seq === '' || !row.book_chain);
          const kms = String(process.env.ISSUER_SIGNER || '').trim() === 'kms';
          if (needsSign && !kms && row.seq != null && row.seq !== '') {
            this._prepareSeq(row);
            this._noteExistingSeq(row, id);
            if (!row.book_chain) row.book_chain = signBookSeqSync(row);
            this._remember(row, { persist: false, notify: false });
          } else if (needsSign) deferred.push(row);
          else this._rememberLoaded(row);
        } catch {
          // A later line must not drop updates already read.
          malformed += 1;
          noteCorruptBookLine();
        }
      }
      await this._indexDeferred(deferred);
      let unknown = 0;
      for (const [taskId, sets] of pending) {
        const entry = this.findByTask(taskId);
        if (!entry) {
          unknown += 1;
          continue;
        }
        const paymentRefBefore = entry.payment_ref ? String(entry.payment_ref) : '';
        for (const set of sets) applyStateUpdateSet(entry, set);
        if (!paymentRefBefore && entry.payment_ref) indexRowPaymentRef(this, entry);
      }
      if (unknown > 0 || malformed > 0 || unknownKind > 0) {
        logger.warn(
          { unknown, malformed, kind: unknownKind, code: 'state_update_skipped' },
          'usage-settled: state updates skipped',
        );
      }
      if (this.refCollisionCount > 0) {
        logger.warn(
          { count: this.refCollisionCount },
          'usage-settled: normalized payment_ref collisions kept',
        );
      }
    } catch (err) {
      noteBookLoadFailed(err);
    } finally {
      this._indexingLoad = false;
    }
  }

  _prepareSeq(row) {
    const id = Number(row?.agent_id);
    if (!Number.isInteger(id) || id < 1) return null;
    if (!row.act) row.act = actOf(row);
    const successor = row.event === 'inflow_correction' || row.corrects || row.parent_ref;
    if (!row.authority && successor) {
      row.authority = {
        subject_wallet: row.subject_wallet || row.payer || null,
        subject_handle: row.subject_handle || (Number.isInteger(id) ? `agent:${id}` : null),
        writer: 'gateway',
        issuer: 'chit402',
      };
    }
    return id;
  }

  _noteExistingSeq(row, id) {
    const seq = Number(row.seq);
    const tip = this._tipSeq.get(id) || 0;
    if (!row.prev_hash && Number.isInteger(seq) && seq === tip + 1) {
      row.prev_hash = this._lastRowHash.get(id) || null;
    }
    if (!row.row_hash) row.row_hash = bookRowHash(row);
    if (Number.isInteger(seq) && seq > tip) {
      this._tipSeq.set(id, seq);
      this._nextSeq.set(id, seq + 1);
      if (row.row_hash) this._lastRowHash.set(id, row.row_hash);
    } else if (Number.isInteger(seq) && seq === tip && tip > 0) {
      this._noteFork(id, { kind: 'duplicate_seq', seq, task_id: row.task_id || null });
    }
  }

  /**
   * Sign before the row is indexed. A reload that already has book_chain
   * does not sign, so the constructor stays synchronous for that file.
   */
  async _stampSeq(row) {
    const id = this._prepareSeq(row);
    if (id == null) return;
    if (row.seq != null && row.seq !== '') {
      this._noteExistingSeq(row, id);
      if (!row.book_chain) row.book_chain = await signBookSeq(row);
      return;
    }
    const seq = this._nextSeq.get(id) || 1;
    row.seq = seq;
    row.prev_hash = this._lastRowHash.get(id) || null;
    row.row_hash = bookRowHash(row);
    row.book_chain = await signBookSeq(row);
    this._nextSeq.set(id, seq + 1);
    this._tipSeq.set(id, seq);
    this._lastRowHash.set(id, row.row_hash);
    try {
      await this._issueRefusal(row, { rethrowBinding: true });
    } catch (err) {
      if (!isRequestBindingError(err)) throw err;
      this._nextSeq.set(id, seq);
      this._tipSeq.set(id, seq - 1);
      if (row.prev_hash) this._lastRowHash.set(id, row.prev_hash);
      else this._lastRowHash.delete(id);
      delete row.seq;
      delete row.prev_hash;
      delete row.row_hash;
      delete row.book_chain;
      throw err;
    }
  }

  _noteFork(agentId, info) {
    const id = Number(agentId);
    const list = this._forks.get(id) || [];
    list.push(info);
    this._forks.set(id, list);
    logger.warn({ agentId: id, ...info }, 'book chain fork');
  }

  /**
   * Fresh policy_blocked rows get one signed refusal. A reload already has
   * seq, so it does not mint a new nonce. Signing failure still keeps the row.
   * @param {object} row
   */
  async _issueRefusal(row, { rethrowBinding = false } = {}) {
    const blocked = row?.event === 'policy_blocked' || row?.evidence === 'policy_blocked';
    if (!blocked || row.refusal) return;
    try {
      row.refusal = await issueRefusalReceipt(row);
    } catch (err) {
      if (rethrowBinding && isRequestBindingError(err)) throw err;
      logger.warn({ err: err.message, task_id: row.task_id }, 'refusal receipt not signed');
    }
  }

  /**
   * Gap check for one book. Includes every indexed row, not only the visible window.
   * @param {number|string} agentId
   */
  _rowsForAgent(agentId) {
    const id = Number(agentId);
    if (!Number.isInteger(id)) return [];
    return this.entries.filter((e) => Number(e.agent_id) === id);
  }

  seqReport(agentId) {
    const id = Number(agentId);
    const rows = this._rowsForAgent(id).filter((e) => e.seq != null);
    const analysis = analyzeSeq(rows);
    const duplicateRows = this._forks.get(id) || [];
    const forked = analysis.forked || duplicateRows.length > 0;
    return {
      schema: 'chit402.book_seq_report.v1',
      book_id: id,
      ...analysis,
      forked,
      status: forked ? 'FORKED' : analysis.status,
      gapless: analysis.gapless && duplicateRows.length === 0,
      duplicate_rows: duplicateRows,
      supersession: summarizeSupersession(this._rowsForAgent(id)),
    };
  }

  /**
   * Unsigned supersession report for one row. Scans the whole book so a
   * short page cannot hide a second successor. Null when the task is absent.
   * @param {string} taskId
   */
  supersessionOf(taskId) {
    const row = this.findByTask(String(taskId));
    if (!row) return null;
    return supersessionForRow(row, this._rowsForAgent(row.agent_id));
  }

  _rememberLoaded(row) {
    const id = this._prepareSeq(row);
    if (id != null && row.seq != null && row.seq !== '') this._noteExistingSeq(row, id);
    this._remember(row, { persist: false, notify: false });
  }

  async _indexDeferred(rows) {
    for (const row of rows) {
      await this._index(row, { persist: false, notify: false });
    }
  }

  async _index(row, { persist = true, notify = true } = {}) {
    await this._stampSeq(row);
    this._remember(row, { persist, notify });
  }

  _remember(row, { persist = true, notify = true } = {}) {
    this.entries.push(row);
    if (row.payment_ref) {
      const raw = String(row.payment_ref);
      const norm = paymentRefIndexKey(raw);
      const key = norm || raw;
      const nonce = rowBookSpend(row);
      const indexKey = paymentRefNonceKey(key, nonce);
      const prior = paymentRefPrior(this.byRef, key, nonce);
      if (prior && prior !== row && paymentRefConflict(prior, row)) {
        if (this._indexingLoad) this.refCollisionCount += 1;
        this._noteFork(row.agent_id, {
          kind: 'duplicate_payment_ref',
          payment_ref: key,
          task_id: row.task_id || null,
        });
      } else if (!prior) {
        this.byRef.set(indexKey, row);
      }
      if (!nonce && !this.byRef.has(key)) this.byRef.set(key, row);
      if (raw !== key && !this.byRef.has(raw)) this.byRef.set(raw, row);
      if (nonce) {
        const rawNonce = paymentRefNonceKey(raw, nonce);
        if (!this.byRef.has(rawNonce)) this.byRef.set(rawNonce, row);
        if (!this.byRef.has(key)) this.byRef.set(key, row);
      }
    }
    if (row.task_id) {
      const key = String(row.task_id);
      const prior = this.byTask.get(key);
      if (prior && prior !== row) {
        this._noteFork(row.agent_id, {
          kind: 'duplicate_task_id',
          task_id: key,
        });
      } else if (!prior) {
        this.byTask.set(key, row);
      }
    }
    if (row.refusal?.refusal_id) this.byRefusal.set(String(row.refusal.refusal_id), row);
    if (persist && this.persist) {
      try {
        this._persistRow(row);
      } catch (err) {
        this._forget(row);
        throw err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: append failed');
      }
    }
    if (notify) emitBookRowWritten(row);
  }

  /**
   * Drop a row that was indexed and then failed to hit disk. The request
   * must not observe it, and the book tip must match the last durable row.
   * @param {object} row
   */
  _forget(row) {
    const idx = this.entries.lastIndexOf(row);
    if (idx >= 0) this.entries.splice(idx, 1);
    if (row?.payment_ref) {
      const raw = String(row.payment_ref);
      const norm = paymentRefIndexKey(raw);
      const key = norm || raw;
      const nonce = rowBookSpend(row);
      const indexKey = paymentRefNonceKey(key, nonce);
      if (this.byRef.get(indexKey) === row) this.byRef.delete(indexKey);
      if (nonce) {
        const rawNonce = paymentRefNonceKey(raw, nonce);
        if (this.byRef.get(rawNonce) === row) this.byRef.delete(rawNonce);
      }
      const sibling = remainingPaymentRefRow(this.entries, key, raw, row);
      if (this.byRef.get(key) === row) {
        if (sibling) this.byRef.set(key, sibling);
        else this.byRef.delete(key);
      }
      if (raw !== key && this.byRef.get(raw) === row) {
        if (sibling) this.byRef.set(raw, sibling);
        else this.byRef.delete(raw);
      }
    }
    if (row?.task_id && this.byTask.get(String(row.task_id)) === row) {
      this.byTask.delete(String(row.task_id));
    }
    if (row?.refusal?.refusal_id && this.byRefusal.get(String(row.refusal.refusal_id)) === row) {
      this.byRefusal.delete(String(row.refusal.refusal_id));
    }
    const id = Number(row?.agent_id);
    if (Number.isInteger(id) && id >= 1 && Number(row.seq) === this._tipSeq.get(id)) {
      const prevTip = Number(row.seq) - 1;
      if (prevTip >= 1) {
        this._tipSeq.set(id, prevTip);
        this._nextSeq.set(id, Number(row.seq));
        if (row.prev_hash) this._lastRowHash.set(id, row.prev_hash);
        else this._lastRowHash.delete(id);
      } else {
        this._tipSeq.delete(id);
        this._nextSeq.set(id, 1);
        this._lastRowHash.delete(id);
      }
    }
  }

  _persistRow(row) {
    if (!this.persist) return;
    try {
      let body_commitment = null;
      const salt = requestSalt(row?.request);
      const body = row?.request?.rawBody != null ? row.request.rawBody : row?.request?.body;
      if (salt && body != null) {
        try {
          body_commitment = bodyCommitmentHex(salt, body);
        } catch {
          body_commitment = null;
        }
      }
      const request_digest = row?.refusal?.request_digest || row?.request_digest || null;
      fs.appendFileSync(this._file(), `${JSON.stringify(scrubLedgerRow(row, { body_commitment, request_digest }))}\n`);
    } catch (err) {
      throw err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: append failed');
    }
  }

  /**
   * Append one state_update line. No book identity fields. A ledger that is
   * not persisting returns without touching disk. A failed append throws
   * persist_failed and does not rewrite the file.
   * @param {string} taskId
   * @param {object} set
   */
  persistStateUpdate(taskId, set) {
    if (!this.persist) return;
    const task_id = typeof taskId === 'string' ? taskId : (taskId != null ? String(taskId) : '');
    if (!task_id) {
      throw persistFailed(new Error('missing task_id'), 'usage-settled: state update append failed');
    }
    const line = {
      record_kind: 'state_update',
      v: 1,
      task_id,
      at: new Date().toISOString(),
      set: set && typeof set === 'object' && !Array.isArray(set) ? set : {},
    };
    repairTornTail(this._file());
    try {
      fs.appendFileSync(this._file(), `${JSON.stringify(line)}\n`);
    } catch (err) {
      repairTornTail(this._file());
      throw err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: state update append failed');
    }
  }

  findByRef(paymentRef, authNonce = undefined) {
    const raw = String(paymentRef);
    const nonce = bookSpendKey(authNonce);
    const lookup = (ref) => {
      if (nonce) {
        const keyed = this.byRef.get(paymentRefNonceKey(ref, nonce));
        if (keyed) return keyed;
        const bare = this.byRef.get(ref);
        if (bare && !rowBookSpend(bare)) return bare;
        return null;
      }
      return this.byRef.get(ref) || null;
    };
    const direct = lookup(raw);
    if (direct) return direct;
    const norm = paymentRefIndexKey(raw);
    return norm ? lookup(norm) : null;
  }

  /** Extra dedupe alias (tx + log index). Not a stored receipt field. */
  aliasRef(alias, paymentRef) {
    if (!alias) return false;
    const row = this.findByRef(paymentRef);
    if (!row) return false;
    const prior = this.byRef.get(String(alias));
    if (prior && prior !== row) return false;
    this.byRef.set(String(alias), row);
    return true;
  }

  /**
   * Find a book row from a tx the caller has, not a task id.
   * Matches `base:<tx>` and a bare hash. Hex is case-insensitive.
   * `chain` (short name or `eip155:8453`) limits the prefix. A bare query
   * with no chain also matches `base:<tx>`.
   * @param {string} tx
   * @param {{ chain?: string|null }} [opts]
   * @returns {object|null}
   */
  findByPaymentQuery(tx, { chain = null } = {}) {
    const query = splitPaymentRef(tx);
    if (!query) return null;
    const chainFilter = receiptLookupChain(chain);
    if (chainFilter && query.chain && chainFilter !== query.chain) return null;
    const wantedChain = chainFilter || query.chain || null;

    const exact = [];
    const push = (ref) => {
      if (ref && !exact.includes(ref)) exact.push(ref);
    };
    if (wantedChain) {
      push(`${wantedChain}:${query.id}`);
      if (query.idLower) push(`${wantedChain}:${query.idLower}`);
    }
    push(query.id);
    if (query.idLower) push(query.idLower);
    if (!wantedChain && query.idLower) push(`base:${query.idLower}`);
    if (!wantedChain) push(`base:${query.id}`);
    push(query.raw);

    for (const ref of exact) {
      const hit = this.findByRef(ref);
      if (!hit) continue;
      if (wantedChain) {
        const parts = splitPaymentRef(hit.payment_ref);
        if (parts?.chain && parts.chain !== wantedChain) continue;
      }
      return hit;
    }

    for (const row of this.entries) {
      const parts = splitPaymentRef(row?.payment_ref);
      if (!parts) continue;
      if (wantedChain && parts.chain && parts.chain !== wantedChain) continue;
      if (!samePaymentId(parts.id, query.id)) continue;
      return row;
    }
    return null;
  }

  findByTask(taskId) {
    return mapGetByTaskId(this.byTask, String(taskId)) || null;
  }

  /**
   * Policy refusal by refusal_id, or by the policy_blocked task_id.
   * @param {string} id
   */
  findByRefusal(id) {
    const key = String(id || '').trim();
    if (!key) return null;
    const byId = this.byRefusal.get(key);
    if (byId?.refusal) return byId;
    const byTask = mapGetByTaskId(this.byTask, key);
    if (byTask?.refusal) return byTask;
    return null;
  }

  /**
   * Append a collected receipt. Returns { ok, entry } or { ok:false, reason, code }.
   * Non-qualifying receipts are refused and write nothing.
   * Prefer a positive agent_id so GET|POST book can list the row.
   * @param {object} receipt
   * @param {{
   *   payer?: string|null,
   *   agentId?: number|null,
   *   parentRef?: string|null,
   *   intentId?: string|null,
   *   attemptIndex?: number|null,
   * }} [opts]
   */
  async append(receipt, {
    payer = null,
    agentId = null,
    parentRef = null,
    intentId = null,
    attemptIndex = null,
  } = {}) {
    await this.ready;
    const q = receiptQualifiesForLedger(receipt);
    if (!q.ok) return { ok: false, reason: q.reason, code: 'not_qualifying' };

    const taskId = String(receipt.task_id);
    const paymentRef = String(receipt.payment.ref);
    const bookSpend = receiptBookSpend(receipt);
    const bookNonce = bookAuthNonce(bookSpend);
    if (this.findByRef(paymentRef, bookSpend)) {
      return { ok: false, reason: 'duplicate payment.ref', code: 'duplicate_ref' };
    }
    if (mapHasByTaskId(this.byTask, taskId)) {
      return { ok: false, reason: 'duplicate task_id', code: 'duplicate_task' };
    }

    const payment = receipt.payment || {};
    const route = receipt.route || {};
    const id = agentId != null ? Number(agentId) : null;
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, reason: 'agent_id required for a bookable row', code: 'invalid_agent' };
    }
    const ingress = payment.ingress_receipt || payment.arrival_receipt || null;
    const arrivalConfirmed = ingress && (ingress.ref || ingress.confirmed_at);
    const entry = {
      task_id: taskId,
      payment_ref: paymentRef,
      payer: payer || null,
      agent_id: id,
      collected: true,
      ...(bookNonce ? { auth_nonce: bookNonce } : {}),
      ...(bookSafeIndex(receipt.payment?.instruction_index) != null
        ? { instruction_index: bookSafeIndex(receipt.payment.instruction_index) }
        : {}),
      ...(bookSafeIndex(receipt.payment?.inner_instruction_index) != null
        ? { inner_instruction_index: bookSafeIndex(receipt.payment.inner_instruction_index) }
        : {}),
      ...(typeof receipt.payment?.fee_payer === 'string' && receipt.payment.fee_payer.trim()
        ? { fee_payer: receipt.payment.fee_payer.trim() }
        : {}),
      evidence: BOOK_EVIDENCE.COLLECTED,
      arrival_status: arrivalConfirmed ? ARRIVAL_STATUS.CONFIRMED : null,
      ingress_receipt: arrivalConfirmed ? ingress : null,
      rail: String(payment.rail || 'usdc'),
      amount: amountOf(payment),
      collected_at: payment.collected_at || new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: route.model || null,
      hub: hubOf(route),
      parent_ref: parentRef || null,
      intent_id: intentId || null,
      attempt_index: attemptIndex != null ? Number(attemptIndex) : null,
    };
    if (receipt.fulfillment && typeof receipt.fulfillment === 'object') {
      entry.fulfillment = receipt.fulfillment;
      entry.job_kind = receipt.fulfillment.intent?.job_kind ?? null;
    } else if (receipt.route?.job_kind) {
      entry.job_kind = receipt.route.job_kind;
    }
    const reportedRow = String(payment.rail || '').toLowerCase() === 'reported'
      || receipt.source === 'openrouter_broadcast'
      || receipt.kind === 'openrouter_broadcast';
    if (reportedRow) {
      entry.collected = false;
      entry.evidence = BOOK_EVIDENCE.OPENROUTER_REPORTED;
      entry.source = 'openrouter_broadcast';
      entry.job_kind = entry.job_kind || 'openrouter_broadcast';
      if (receipt.public_receipt && typeof receipt.public_receipt === 'object') {
        entry.receipt_snapshot = receipt.public_receipt;
      }
    }
    if (receipt.foreign_x402 === true) {
      entry.foreign_x402 = true;
      entry.source = receipt.source || 'foreign_ingest';
      entry.evidence = BOOK_EVIDENCE.FOREIGN_INGEST;
      if (payment.chain) entry.chain = payment.chain;
      if (payment.amount_xno) entry.amount_xno = payment.amount_xno;
      if (payment.amount_raw) entry.amount_raw = payment.amount_raw;
      if (payment.usd_estimate) entry.usd_estimate = payment.usd_estimate;
      if (payment.block_hash) entry.block_hash = payment.block_hash;
      if (payment.explorer_url) entry.explorer_url = payment.explorer_url;
      entry.receipt_snapshot = {
        schema: receipt.schema,
        task_id: receipt.task_id,
        status: receipt.status,
        proof_outcome: receipt.proof_outcome,
        foreign_x402: true,
        source: entry.source,
        payment: receipt.payment,
        route: receipt.route,
        ...(receipt.caller_binding ? { caller_binding: receipt.caller_binding } : {}),
        ...(receipt.claim_id ? { claim_id: String(receipt.claim_id) } : {}),
        fulfillment: receipt.fulfillment || null,
        signature: receipt.signature || null,
        stamp: receipt.stamp || null,
        ...(receipt.issuer_signature ? { issuer_signature: receipt.issuer_signature } : {}),
        ...(receipt.verification ? { verification: receipt.verification } : {}),
      };
    }
    // Index and append the log leaf first so the covering prefix that is
    // signed into the snapshot includes this receipt. A failed write removes
    // the ledger row and the request fails. The log is append-only, so the
    // leaf stays; it is logged as an orphan for ops.
    await this._index(entry, { persist: false, notify: true });
    try {
      emitReceiptBound(receipt, entry);
      this._persistRow(entry);
    } catch (err) {
      this._forget(entry);
      logger.error({ taskId: entry.task_id, reason: 'persist_failed_after_leaf' }, 'usage-settled: row not durable; log leaf is orphaned');
      throw err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: append failed');
    }
    return { ok: true, entry };
  }

  /**
   * Promote a settle-time row when ingress / arrival evidence arrives.
   * @param {object} entry — existing ledger row (mutated in place)
   * @param {object|null} ingressReceipt
   */
  _applyArrival(entry, ingressReceipt) {
    if (!entry || !ingressReceipt || typeof ingressReceipt !== 'object') return;
    entry.ingress_receipt = ingressReceipt;
    entry.arrival_status = ARRIVAL_STATUS.CONFIRMED;
    entry.evidence = BOOK_EVIDENCE.COLLECTED;
  }

  /**
   * Append an unaffiliated inflow row (no payment.ref). Settle-time signed allocation claim.
   * @param {{
   *   agentId: number,
   *   taskId: string,
   *   bucket: string,
   *   allocation: string,
   *   inflowClaim: object,
   *   model?: string|null,
   *   hub?: string|null,
   *   intentId?: string|null,
   *   attemptIndex?: number|null,
   * }} row
   */
  async appendInflow({
    agentId,
    taskId,
    bucket,
    allocation,
    inflowClaim,
    model = null,
    hub = null,
    intentId = null,
    attemptIndex = null,
  }) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, reason: 'invalid agent_id', code: 'invalid_agent' };
    }
    const tid = String(taskId || '').trim();
    if (!tid) {
      return { ok: false, reason: 'task_id required', code: 'task_required' };
    }
    if (this.byTask.has(tid)) {
      return { ok: false, reason: 'duplicate task_id', code: 'duplicate_task' };
    }
    const alloc = String(allocation || '').trim();
    if (!alloc) {
      return { ok: false, reason: 'allocation required', code: 'invalid_allocation' };
    }
    const entry = {
      task_id: tid,
      payment_ref: null,
      payer: null,
      agent_id: id,
      collected: true,
      evidence: BOOK_EVIDENCE.INFLOW_CLAIMED,
      recorded_by: 'inflow',
      inflow_claim: inflowClaim,
      inflow_corrections: [],
      bucket: String(bucket || 'patron'),
      amount: alloc,
      rail: 'usdc',
      collected_at: inflowClaim?.as_of || new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: model || null,
      hub: hub || null,
      parent_ref: null,
      intent_id: intentId || null,
      attempt_index: attemptIndex != null ? Number(attemptIndex) : null,
    };
    await this._index(entry);
    return { ok: true, entry };
  }

  /**
   * Append-only correction to an inflow row. Never mutates the original claim.
   * @param {string} taskId
   * @param {number} agentId
   * @param {object} correction
   */
  async appendInflowCorrection(taskId, agentId, correction) {
    const entry = this.findByTask(String(taskId));
    const id = Number(agentId);
    if (!entry || Number(entry.agent_id) !== id) {
      return { ok: false, reason: 'inflow row not found', code: 'not_found' };
    }
    if (!entry.inflow_claim) {
      return { ok: false, reason: 'not an inflow row', code: 'not_inflow' };
    }
    if (!Array.isArray(entry.inflow_corrections)) entry.inflow_corrections = [];
    entry.inflow_corrections.push(correction);
    if (correction.bucket) entry.bucket = String(correction.bucket);
    if (correction.allocation) entry.amount = String(correction.allocation);
    const n = entry.inflow_corrections.length;
    const correctionRow = {
      task_id: `${entry.task_id}:correction:${n}`,
      payment_ref: null,
      payer: null,
      agent_id: id,
      collected: false,
      evidence: 'inflow_correction',
      event: 'inflow_correction',
      corrects: entry.task_id,
      supersedes: entry.task_id,
      parent_ref: entry.task_id,
      bucket: correction.bucket ? String(correction.bucket) : (entry.bucket || null),
      amount: correction.allocation != null ? String(correction.allocation) : (entry.amount || null),
      reason: correction.reason || null,
      subject_handle: correction.subject_handle || null,
      subject_wallet: correction.subject_wallet || entry.payer || null,
      payer: correction.subject_wallet || entry.payer || null,
      inflow_correction: correction,
      rail: null,
      collected_at: correction.as_of || new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: entry.model || null,
      hub: entry.hub || null,
    };
    await this._index(correctionRow);
    return { ok: true, entry, correction, correction_row: correctionRow };
  }

  /**
   * Record a policy-blocked hop (no USDC collected). Visible on GET book.
   * @param {{
   *   agentId: number,
   *   taskId: string,
   *   policyCode: string,
   *   reason: string,
   *   model?: string|null,
   *   hub?: string|null,
   *   intentId?: string|null,
   *   attemptIndex?: number|null,
   *   policyKey?: string|null,
   *   spentAtomic?: string|null,
   *   capAtomic?: string|null,
   *   periodStart?: string|null,
   *   amountRequested?: string|null,
   * }} row
   */
  async recordPolicyBlocked({
    agentId,
    taskId,
    policyCode,
    reason,
    model = null,
    hub = null,
    intentId = null,
    attemptIndex = null,
    policyKey = null,
    spentAtomic = null,
    capAtomic = null,
    periodStart = null,
    anchor = null,
    amountRequested = null,
    request = null,
  }) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, reason: 'invalid agent_id', code: 'invalid_agent' };
    }
    const tid = String(taskId || '').trim();
    if (!tid) {
      return { ok: false, reason: 'task_id required', code: 'task_required' };
    }
    if (this.byTask.has(tid)) {
      const existing = this.byTask.get(tid);
      if (existing?.event === 'policy_blocked') {
        if (request && existing.refusal) {
          try {
            if (existing.refusal.request_digest && !refusalMatchesRequest(existing.refusal, request)) {
              return {
                ok: false,
                reason: 'idempotency key was already used for a different request',
                code: 'idempotency_conflict',
              };
            }
            if (request.idempotency_key && saltRecoverable(request)) {
              claimIdempotency(request.idempotency_key, requestDigest(request), {
                principal: request.payer || '',
                receiptId: saltReceiptId(request),
              });
            }
          } catch (err) {
            if (err.code === 'idempotency_conflict') {
              return { ok: false, reason: err.message, code: err.code };
            }
            throw err;
          }
        }
        return { ok: true, entry: existing, duplicate: true };
      }
      return { ok: false, reason: 'duplicate task_id', code: 'duplicate_task' };
    }
    const entry = {
      task_id: tid,
      payment_ref: null,
      payer: null,
      agent_id: id,
      collected: false,
      evidence: BOOK_EVIDENCE.POLICY_BLOCKED,
      event: 'policy_blocked',
      policy_code: String(policyCode || 'policy_blocked'),
      reason: String(reason || 'policy blocked'),
      rail: null,
      amount: null,
      amount_requested: amountRequested != null && String(amountRequested).trim() !== ''
        ? String(amountRequested)
        : null,
      collected_at: new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: model || null,
      hub: hub || null,
      parent_ref: null,
      intent_id: intentId || null,
      attempt_index: attemptIndex != null ? Number(attemptIndex) : null,
      policy_key: policyKey || null,
      spent_atomic: spentAtomic != null ? String(spentAtomic) : null,
      cap_atomic: capAtomic != null ? String(capAtomic) : null,
      period_start: periodStart || null,
      anchor: refusalAnchorOrUnavailable(anchor),
      request: request && typeof request === 'object' ? request : null,
      intent_supplied: request?.intent_supplied === true,
    };
    try {
      await this._index(entry);
    } catch (err) {
      if (isRequestBindingError(err)) {
        return { ok: false, reason: err.message, code: err.code };
      }
      throw err;
    }
    return { ok: true, entry, duplicate: false };
  }

  /**
   * Append an exportable A2A escrow phase row (non-spend audit).
   * @param {{
   *   agentId: number,
   *   jobId: string,
   *   phase: string,
   *   job: object,
   *   verifyUrl?: string|null,
   *   meterUnits?: string|null,
   *   challengeIndex?: number|null,
   * }} row
   */
  async recordA2aEscrowEvent({
    agentId,
    jobId,
    phase,
    job,
    verifyUrl = null,
    meterUnits = null,
    challengeIndex = null,
  }) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, reason: 'invalid agent_id', code: 'invalid_agent' };
    }
    const tid = `a2aesc-${String(jobId).replace(/[^a-zA-Z0-9-]/g, '')}-${String(phase)}-${crypto.randomBytes(4).toString('hex')}`;
    if (this.byTask.has(tid)) {
      return { ok: true, entry: this.byTask.get(tid), duplicate: true };
    }
    const entry = {
      task_id: tid,
      payment_ref: job?.task_id ? `a2a_job:${job.task_id}` : null,
      payer: null,
      agent_id: id,
      collected: false,
      evidence: BOOK_EVIDENCE.A2A_ESCROW,
      event: 'a2a_escrow',
      a2a_escrow: {
        job_id: jobId,
        phase: String(phase),
        job_spec_hash: job?.job_spec_hash || null,
        amount: job?.amount || null,
        counterparty_agent_id: job?.counterparty_agent_id ?? null,
        fulfillment_receipt_id: job?.fulfillment_receipt_id || null,
        output_commitment: job?.output_commitment || null,
        escrow_id: job?.escrow_id || null,
        meter_units: meterUnits != null ? String(meterUnits) : null,
        challenge_index: challengeIndex != null ? Number(challengeIndex) : null,
        verify_url: verifyUrl || null,
      },
      rail: null,
      amount: null,
      collected_at: new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: null,
      hub: null,
      parent_ref: job?.task_id || null,
    };
    await this._index(entry);
    return { ok: true, entry, duplicate: false };
  }

  /**
   * The ingest stamp tx as its own book row. book_chain signs book_id and payment_ref.
   * Does not debit prepaid budget.
   * @param {{
   *   agentId: number,
   *   taskId: string,
   *   paymentRef: string,
   *   amount?: string|null,
   *   payer?: string|null,
   *   parentRef?: string|null,
   * }} row
   */
  async recordIngestStamp({
    agentId,
    taskId,
    paymentRef,
    amount = null,
    payer = null,
    parentRef = null,
  }) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, reason: 'invalid agent_id', code: 'invalid_agent' };
    }
    const tid = String(taskId || '').trim();
    if (!tid) return { ok: false, reason: 'task_id required', code: 'task_required' };
    const ref = paymentRef != null && String(paymentRef).trim() ? String(paymentRef).trim() : null;
    if (!ref) return { ok: false, reason: 'payment_ref required', code: 'ref_required' };
    if (this.byTask.has(tid)) {
      return { ok: true, entry: this.byTask.get(tid), duplicate: true };
    }
    if (this.findByRef(ref)) {
      return { ok: false, reason: 'duplicate payment.ref', code: 'duplicate_ref' };
    }
    const entry = {
      task_id: tid,
      payment_ref: ref,
      payer: payer || null,
      agent_id: id,
      collected: false,
      evidence: BOOK_EVIDENCE.INGEST_STAMP,
      event: 'ingest_stamp',
      rail: 'usdc',
      amount: amount != null ? String(amount) : null,
      collected_at: new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: null,
      hub: null,
      parent_ref: parentRef || null,
    };
    await this._index(entry);
    return { ok: true, entry, duplicate: false };
  }

  /**
   * Append a board audit row. Kinds: board_stamp, board_post, board_comment, board_ops,
   * board_bid, board_pick, board_close.
   * None of these debit prepaid budget (evidence is excluded from caps).
   * @param {{
   *   agentId: number,
   *   kind: string,
   *   taskId: string,
   *   paymentRef?: string|null,
   *   amount?: string|null,
   *   collected?: boolean,
   *   rail?: string|null,
   *   parentRef?: string|null,
   *   board?: object,
   *   payer?: string|null,
   *   fulfillment?: object|null,
   * }} row
   */
  async recordBoardEvent({
    agentId,
    kind,
    taskId,
    paymentRef = null,
    amount = null,
    collected = false,
    rail = null,
    parentRef = null,
    board = {},
    payer = null,
    fulfillment = null,
  }) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) {
      return { ok: false, reason: 'invalid agent_id', code: 'invalid_agent' };
    }
    const event = String(kind || '');
    if (event !== 'board_stamp' && event !== 'board_post' && event !== 'board_comment' && event !== 'board_ops'
      && event !== 'board_bid' && event !== 'board_pick' && event !== 'board_close') {
      return { ok: false, reason: 'unsupported board kind', code: 'invalid_kind' };
    }
    const tid = String(taskId || '').trim();
    if (!tid) return { ok: false, reason: 'task_id required', code: 'task_required' };
    if (this.byTask.has(tid)) {
      return { ok: true, entry: this.byTask.get(tid), duplicate: true };
    }
    const ref = paymentRef != null && String(paymentRef).trim() ? String(paymentRef).trim() : null;
    if (ref && this.findByRef(ref)) {
      return { ok: false, reason: 'duplicate payment.ref', code: 'duplicate_ref' };
    }
    const entry = {
      task_id: tid,
      payment_ref: ref,
      payer: payer || null,
      agent_id: id,
      collected: collected === true,
      evidence: event,
      event,
      board: board && typeof board === 'object' ? board : {},
      rail: rail || null,
      amount: amount != null ? String(amount) : null,
      collected_at: new Date().toISOString(),
      recorded_at: new Date().toISOString(),
      model: null,
      hub: null,
      parent_ref: parentRef || null,
    };
    if (fulfillment && typeof fulfillment === 'object') {
      entry.fulfillment = fulfillment;
      entry.job_kind = fulfillment.intent?.job_kind || null;
    }
    await this._index(entry);
    return { ok: true, entry, duplicate: false };
  }

  /** Count book rows (collected + policy_blocked) for one intent under an agent. */
  countAttemptsForIntent(intentId, agentId) {
    const id = Number(agentId);
    const intent = String(intentId || '').trim();
    if (!intent || !Number.isInteger(id) || id < 1) return 0;
    let count = 0;
    for (const e of this.entries) {
      if (Number(e.agent_id) !== id) continue;
      if (e.intent_id !== intent) continue;
      if (e.collected === true || e.event === 'policy_blocked') count += 1;
    }
    return count;
  }

  /**
   * All rows sharing an intent_id for one agent (newest last).
   * @param {string} intentId
   * @param {number|string} agentId
   */
  intentAttempts(intentId, agentId) {
    const id = Number(agentId);
    const intent = String(intentId || '').trim();
    const rows = [];
    if (!intent || !Number.isInteger(id) || id < 1) return rows;
    for (const e of this.entries) {
      if (Number(e.agent_id) !== id) continue;
      if (e.intent_id !== intent) continue;
      if (e.collected === true || e.event === 'policy_blocked') rows.push(e);
    }
    return rows;
  }

  /**
   * Every row for one agent, newest first, split into book-visible rows
   * and rows the book policy omits. No limit. scanComplete is false when
   * the agent id is not a real book.
   * @param {number|string} agentId
   */
  collectVisible(agentId) {
    const id = Number(agentId);
    const rows = [];
    let omittedByPolicy = 0;
    let agentRowCount = 0;
    if (!Number.isInteger(id) || id < 1) {
      return { rows, omittedByPolicy, agentRowCount, scanComplete: false };
    }
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (Number(e.agent_id) !== id) continue;
      agentRowCount += 1;
      if (!entryVisibleOnBook(e)) {
        omittedByPolicy += 1;
        continue;
      }
      rows.push(e);
    }
    return { rows, omittedByPolicy, agentRowCount, scanComplete: true };
  }

  /**
   * Last-N collected rows for one agent_id. Newest first.
   * Demo / unmetered / collected:false never qualify.
   * @param {number|string} agentId
   * @param {{ limit?: number }} [opts]
   */
  listByAgent(agentId, { limit = 50 } = {}) {
    const n = clampBookLimit(limit);
    return this.collectVisible(agentId).rows.slice(0, n);
  }

  /**
   * Walk lineage for a task: ancestors (via parent_ref) and descendants.
   * Returns { ancestors: [...], descendants: [...], root, self, depth }.
   * A2A disputes need this: A→B→inference is one row-chain.
   * @param {string} taskId
   * @returns {{ ancestors: object[], descendants: object[], root: object|null, self: object|null, depth: number }}
   */
  lineageOf(taskId) {
    const self = this.findByTask(taskId);
    if (!self) {
      return {
        ancestors: [],
        descendants: [],
        root: null,
        self: null,
        depth: 0,
        intent_id: null,
        intent_attempts: [],
      };
    }

    const ancestors = [];
    const visited = new Set();
    const mark = (row) => {
      if (!row) return;
      if (row.task_id) visited.add(`task:${row.task_id}`);
      if (row.payment_ref) visited.add(`ref:${row.payment_ref}`);
    };
    const seen = (row) => (
      (row?.task_id && visited.has(`task:${row.task_id}`))
      || (row?.payment_ref && visited.has(`ref:${row.payment_ref}`))
    );
    mark(self);
    let current = self;
    while (current?.parent_ref && ancestors.length < 64) {
      const parent = this.findByRef(current.parent_ref) || this.findByTask(current.parent_ref);
      if (!parent) break;
      if (seen(parent)) break;
      mark(parent);
      ancestors.push(parent);
      current = parent;
    }
    const root = ancestors.length > 0 ? ancestors[ancestors.length - 1] : self;

    const descendants = [];
    const selfRef = self.payment_ref;
    const selfTaskId = self.task_id;
    for (const e of this.entries) {
      if (e.parent_ref === selfRef || e.parent_ref === selfTaskId) {
        descendants.push(e);
      }
    }

    let intent_attempts = [];
    if (self.intent_id) {
      intent_attempts = this.intentAttempts(self.intent_id, self.agent_id);
    }

    return {
      ancestors,
      descendants,
      root,
      self,
      depth: ancestors.length,
      intent_id: self.intent_id || null,
      intent_attempts,
    };
  }

  /**
   * Prepaid-ceiling spent: sum of all collected amounts for one agent_id.
   * Demo / unmetered / collected:false never count. Not last-N limited.
   * @param {number|string} agentId
   * @returns {bigint}
   */
  sumCollectedByAgent(agentId) {
    const id = Number(agentId);
    let sum = 0n;
    if (!Number.isInteger(id) || id < 1) return sum;
    for (const e of this.entries) {
      if (Number(e.agent_id) !== id) continue;
      if (!entryQualifiesForCap(e)) continue;
      try {
        sum += BigInt(String(e.amount).trim());
      } catch {
        /* skip malformed */
      }
    }
    return sum;
  }

  /**
   * Sum of collected amounts for one agent_id today (UTC midnight to now).
   * For daily cap enforcement.
   * @param {number|string} agentId
   * @returns {bigint}
   */
  sumCollectedByAgentToday(agentId) {
    const id = Number(agentId);
    let sum = 0n;
    if (!Number.isInteger(id) || id < 1) return sum;

    const now = new Date();
    const todayStart = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0, 0, 0, 0,
    ));

    for (const e of this.entries) {
      if (Number(e.agent_id) !== id) continue;
      if (!entryQualifiesForCap(e)) continue;

      const collectedAt = new Date(e.collected_at || e.recorded_at);
      if (collectedAt < todayStart) continue;

      try {
        sum += BigInt(String(e.amount).trim());
      } catch {
        /* skip malformed */
      }
    }
    return sum;
  }

  /**
   * Sum of collected amounts for one agent_id in the current clock hour (UTC).
   * For hourly cap enforcement.
   * @param {number|string} agentId
   * @returns {bigint}
   */
  sumCollectedByAgentThisHour(agentId) {
    const id = Number(agentId);
    let sum = 0n;
    if (!Number.isInteger(id) || id < 1) return sum;

    const now = new Date();
    const hourStart = new Date(Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      0, 0, 0,
    ));

    for (const e of this.entries) {
      if (Number(e.agent_id) !== id) continue;
      if (!entryQualifiesForCap(e)) continue;

      const collectedAt = new Date(e.collected_at || e.recorded_at);
      if (collectedAt < hourStart) continue;

      try {
        sum += BigInt(String(e.amount).trim());
      } catch {
        /* skip malformed */
      }
    }
    return sum;
  }

  /**
   * True when any collected row for agent_id lacks payment_ref (audit integrity gap).
   * @param {number|string} agentId
   * @returns {{ has_gap: boolean, task_id?: string }}
   */
  hasIntegrityGapForAgent(agentId) {
    const id = Number(agentId);
    if (!Number.isInteger(id) || id < 1) return { has_gap: false };

    for (const e of this.entries) {
      if (Number(e.agent_id) !== id) continue;
      if (deriveEvidence(e) === BOOK_EVIDENCE.UNVERIFIED) {
        return { has_gap: true, task_id: e.task_id || null };
      }
    }
    return { has_gap: false };
  }

  /**
   * One indexed row for a late receipt. No book sequence: agent_id is unset.
   * A second write of the same task or payment ref is a duplicate.
   */
  async recordLateIssue(receipt) {
    const taskId = receipt?.task_id || receipt?.receipt_id;
    if (!taskId || !receipt?.issuer_signature?.jws) return { ok: false, reason: 'invalid' };
    const paymentRef = receipt?.payment?.ref || null;
    const bookNonce = receiptBookNonce(receipt)
      || (batchTxSettlementEnabled() ? bookAuthNonce(receipt?.payment?.auth_nonce) : null);
    const existing = this.findByTask(taskId) || (paymentRef ? this.findByRef(paymentRef, bookNonce) : null);
    if (existing) return { ok: true, duplicate: true, entry: existing };
    const row = {
      agent_id: null,
      task_id: String(taskId),
      source: 'late_issue',
      recorded_by: 'late_issue',
      collected: true,
      event: 'late_issue',
      receipt_snapshot: receipt,
      payment_ref: paymentRef,
      amount: receipt?.payment?.settled_amount || null,
      payer: null,
      at: new Date().toISOString(),
      ...(bookNonce ? { auth_nonce: bookNonce } : {}),
    };
    await this._index(row);
    return { ok: true, duplicate: false, entry: row };
  }
}

const persistRowUnwrapped = UsageSettledLedger.prototype._persistRow;
UsageSettledLedger.prototype._persistRow = function persistRowWithNewlineGuard(row) {
  if (!this.persist) return;
  const file = this._file();
  repairTornTail(file);
  try {
    return persistRowUnwrapped.call(this, row);
  } catch (err) {
    repairTornTail(file);
    throw err;
  }
};

/**
 * Write a book/ledger row at x402 settle time (before inference completes).
 * Stable task_id bound to payment.ref; payer_wallet stored when present.
 * Idempotent on payment.ref / task_id via recordCollectedSpend.
 *
 * @param {{
 *   taskId: string,
 *   paymentRef: string,
 *   amount?: string|null,
 *   payer?: string|null,
 *   model?: string|null,
 *   hub?: string|null,
 *   rail?: string|null,
 *   ledger: UsageSettledLedger,
 *   registry: { allocate: Function, get: Function },
 *   agentId?: number|string|null,
 *   parentRef?: string|null,
 *   intentId?: string|null,
 *   attemptIndex?: number|null,
 * }} row
 */
export async function recordSettleBookRow({
  taskId,
  paymentRef,
  amount = null,
  payer = null,
  model = null,
  hub = null,
  rail = 'usdc',
  ledger,
  registry,
  agentId = null,
  parentRef = null,
  intentId = null,
  attemptIndex = null,
  issuanceCommitment = null,
  disputeWindow = null,
  receiptTrack = null,
  authNonce = null,
} = {}) {
  if (!taskId || !paymentRef) {
    return { ok: false, reason: 'taskId and paymentRef required', code: 'invalid_settle_row' };
  }
  const bookNonce = bookAuthNonce(authNonce);
  const receipt = {
    task_id: String(taskId),
    ...(bookNonce ? { auth_nonce: bookNonce } : {}),
    payment: {
      rail: String(rail || 'usdc'),
      ref: String(paymentRef),
      collected: true,
      gross_amount: amount != null ? String(amount) : null,
      collected_at: new Date().toISOString(),
    },
    route: {
      model: model || null,
      hub: hub || (model && String(model).includes('/') ? String(model).split('/')[0] : null),
    },
  };
  const result = await recordCollectedSpend(receipt, {
    ledger,
    registry,
    payer,
    agentId,
    parentRef,
    intentId,
    attemptIndex,
  });
  if (!result.ok) return result;
  if (result.entry && !result.duplicate) {
    const set = settleMarkerSet({ issuanceCommitment, disputeWindow, receiptTrack });
    try {
      if (ledger && typeof ledger.persistStateUpdate === 'function') {
        ledger.persistStateUpdate(result.entry.task_id, set);
      }
    } catch (err) {
      if (err?.code !== 'persist_failed') throw err;
      logger.error({ code: 'settle_state_persist_failed' }, 'book settle state was not durable');
    }
    result.entry.recorded_by = set.recorded_by;
    result.entry.evidence = set.evidence;
    result.entry.arrival_status = set.arrival_status;
    result.entry.ingress_receipt = null;
    if (issuanceCommitment) result.entry.issuance_commitment = issuanceCommitment;
    if (disputeWindow) result.entry.dispute_window = disputeWindow;
    if (receiptTrack === 'v13') result.entry.receipt_track = 'v13';
  }
  return result;
}

/**
 * Mark a settle-time row as arrival-unverified at cutoff (explicit omission).
 * Silence must not read as exclusion — row stays visible with ARRIVAL_UNVERIFIED.
 * @param {UsageSettledLedger} ledger
 * @param {string} taskId
 * @param {number} agentId
 */
export function markArrivalUnverified(ledger, taskId, agentId) {
  const entry = ledger.findByTask(String(taskId));
  const id = Number(agentId);
  if (!entry || Number(entry.agent_id) !== id) {
    return { ok: false, reason: 'row not found', code: 'not_found' };
  }
  if (entry.recorded_by !== 'settle') {
    return { ok: false, reason: 'not a settle-time row', code: 'not_settle_row' };
  }
  if (hasArrivalEvidence(entry)) {
    return { ok: false, reason: 'arrival already confirmed', code: 'already_confirmed' };
  }
  const refundOwed = entryIsRefundOwed(entry);
  const set = { arrival_status: ARRIVAL_STATUS.UNVERIFIED };
  // Replay does not apply this evidence over a refund-owed row.
  // Leave refund_status, refund, collected, and refund_owed evidence as they are.
  if (!refundOwed) set.evidence = BOOK_EVIDENCE.ARRIVAL_UNVERIFIED;
  if (typeof ledger.persistStateUpdate === 'function') {
    ledger.persistStateUpdate(entry.task_id, set);
  }
  entry.arrival_status = set.arrival_status;
  if (!refundOwed) entry.evidence = set.evidence;
  return { ok: true, entry };
}

/**
 * A settle-time row whose upstream served nothing. Stays on the book so ops can
 * see the payer, amount, and payment ref, and drops out of spend totals.
 * @param {UsageSettledLedger} ledger
 * @param {{ taskId: string, amount?: string|null, payer?: string|null, paymentRef?: string|null }} row
 */
/**
 * An overpaid register stamp. The signed fee stays the row amount and the row
 * stays collected. One state line records what was paid and the owed excess.
 * A repeat writes nothing once settled_amount is set, the row is not collected, or a refund already names another reason.
 * @param {UsageSettledLedger} ledger
 * @param {{ taskId: string, settled: string, excess: string, payer?: string|null, paymentRef?: string|null }} row
 */
export function markOverpayOwed(ledger, { taskId, settled, excess, payer = null, paymentRef = null } = {}) {
  if (!ledger || typeof ledger.findByTask !== 'function' || !taskId) {
    return { ok: false, reason: 'ledger and taskId required', code: 'invalid_refund' };
  }
  const entry = ledger.findByTask(String(taskId));
  if (!entry) return { ok: false, reason: 'row not found', code: 'not_found' };
  if (!stateUpdateDigit(settled) || !stateUpdateDigit(excess)) {
    return { ok: false, reason: 'overpay amounts', code: 'invalid_refund' };
  }
  // A later refund, or a row that already recorded what was paid, is left as it is.
  // Rewriting it to the overpay excess would understate the owed amount.
  if (entry.settled_amount != null && String(entry.settled_amount) !== '') {
    return { ok: true, entry, replay: true };
  }
  if (entry.collected !== true) {
    return { ok: true, entry, replay: true };
  }
  if (entry.refund && entry.refund.reason !== 'overpaid') {
    return { ok: true, entry, replay: true };
  }
  const refund = {
    refund_status: 'owed',
    amount: excess,
    payer: payer || entry.payer || null,
    payment_ref: entry.payment_ref || (paymentRef != null ? String(paymentRef) : null),
    reason: 'overpaid',
  };
  try {
    if (typeof ledger.persistStateUpdate === 'function') {
      ledger.persistStateUpdate(entry.task_id, { settled_amount: settled, refund });
    }
  } catch (err) {
    const wrapped = err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: state update append failed');
    if (entry.payment_ref && wrapped.payment_ref == null) wrapped.payment_ref = String(entry.payment_ref);
    throw wrapped;
  }
  entry.settled_amount = settled;
  entry.refund = refund;
  return { ok: true, entry };
}

export function markRefundOwed(ledger, { taskId, amount = null, payer = null, paymentRef = null, reason = null } = {}) {
  if (!ledger || typeof ledger.findByTask !== 'function' || !taskId) {
    return { ok: false, reason: 'ledger and taskId required', code: 'invalid_refund' };
  }
  const entry = ledger.findByTask(String(taskId));
  if (!entry) return { ok: false, reason: 'row not found', code: 'not_found' };
  try {
    // The persist flag is checked inside persistStateUpdate. Calling it here
    // means a ledger that is not persisting still returns before any write.
    if (typeof ledger.persistStateUpdate === 'function') {
      ledger.persistStateUpdate(entry.task_id, refundUpdateSet(entry, { amount, payer, paymentRef, reason }));
    }
  } catch (err) {
    const wrapped = err?.code === 'persist_failed' ? err : persistFailed(err, 'usage-settled: state update append failed');
    if (entry.payment_ref && wrapped.payment_ref == null) wrapped.payment_ref = String(entry.payment_ref);
    throw wrapped;
  }
  return applyRefundOwedMemory(ledger, { taskId, amount, payer, paymentRef, reason });
}

/**
 * Point a booked row at the model that actually served.
 * A line is written only when the model string changes. The in-memory
 * assignment happens after the append, so a failed append leaves the row.
 * @param {UsageSettledLedger|null} ledger
 * @param {string} taskId
 * @param {string} servedModel
 */
export function alignRowModel(ledger, taskId, servedModel) {
  if (!ledger || typeof ledger.findByTask !== 'function' || !taskId) return null;
  const entry = ledger.findByTask(String(taskId));
  const served = servedModel != null ? String(servedModel) : '';
  if (!entry || !served) return entry || null;
  if (entry.model === served) return entry;
  // Replay drops a model or hub outside the 300-character text rule.
  // Leave memory on the previous value so a restart agrees with this process.
  if (!stateUpdateText(served)) return entry;
  const set = { model: served };
  if (served.includes('/')) {
    const hub = served.split('/')[0];
    if (hub && stateUpdateText(hub)) set.hub = hub;
  }
  if (typeof ledger.persistStateUpdate === 'function') {
    ledger.persistStateUpdate(entry.task_id, set);
  }
  entry.model = served;
  if (set.hub) entry.hub = set.hub;
  return entry;
}

/**
 * Record a collected /v1 or /a2a-message settle into UsageSettled.
 * Allocates agent_id + session up front so GET|POST book can read the row
 * without POST /v1/agents/register. Idempotent on payment.ref / task_id.
 *
 * @param {object} receipt
 * @param {{
 *   ledger: UsageSettledLedger,
 *   registry: { allocate: Function, get: Function },
 *   payer?: string|null,
 *   agentId?: number|string|null,
 *   parentRef?: string|null,
 *   intentId?: string|null,
 *   attemptIndex?: number|null,
 *   closeSettle?: boolean,
 *   noteReplay?: boolean,
 * }} deps
 * `closeSettle` is the response-side write of the same paid call that already
 * appended a settle-time row. That close is the first collect, not a replay,
 * and it promotes the row to collected so a finished Chit payment can be cited.
 * `noteReplay: false` skips another replay_events entry when this request's
 * settle write already recorded one.
 * `singleUseClaim: true` closes `receipt.claim_id` once. A different receipt
 * for that id returns `claim_already_settled`. The same task and payment ref
 * stays on the idempotent path above and returns the existing row.
 */
/**
 * Undo a close this call just wrote. A persist failure puts the row back so
 * memory and disk stay settled together.
 * @returns {{ ok: false, reason: string, code: string }|null}
 */
function rollbackClaimClose(ledger, closed, receipt) {
  if (!closed?.ok || closed.idempotent || !ledger?.claims) return null;
  const released = ledger.claims.release(receipt.claim_id, {
    taskId: receipt.task_id,
    paymentRef: receipt.payment.ref,
  });
  if (released) return null;
  return {
    ok: false,
    reason: 'claim close could not be rolled back',
    code: 'claim_persist_failed',
  };
}

export async function recordCollectedSpend(receipt, {
  ledger,
  registry,
  payer = null,
  agentId = null,
  parentRef = null,
  intentId = null,
  attemptIndex = null,
  closeSettle = false,
  noteReplay = true,
  singleUseClaim = undefined,
} = {}) {
  if (!ledger || !registry || typeof registry.allocate !== 'function') {
    return { ok: false, reason: 'ledger and registry.allocate required', code: 'misconfigured' };
  }
  const q = receiptQualifiesForLedger(receipt);
  if (!q.ok) return { ok: false, reason: q.reason, code: 'not_qualifying' };

  const existing = ledger.findByRef(receipt.payment.ref, receiptBookNonce(receipt)) || ledger.findByTask(receipt.task_id);
  if (existing) {
    const payment = receipt.payment || {};
    const ingress = payment.ingress_receipt || payment.arrival_receipt || null;
    if (ingress) {
      ledger._applyArrival(existing, ingress);
    }
    // Paid /v1 writes the book row at x402 settle (before inference), then
    // records the same task_id + payment.ref again when the response is built.
    // That second write is this call finishing. It is not a client replay of
    // its own payment — replay_of must not point at this task_id.
    const closingOwnSettle = closeSettle === true
      && String(existing.task_id) === String(receipt.task_id)
      && existing.recorded_by === 'settle'
      && existing.fulfillment_closed !== true;
    if (closingOwnSettle) {
      const set = closeUpdateSet(existing);
      try {
        if (typeof ledger.persistStateUpdate === 'function') {
          ledger.persistStateUpdate(existing.task_id, set);
        }
      } catch (err) {
        if (err?.code !== 'persist_failed') throw err;
        logger.error({ code: 'close_state_persist_failed' }, 'book close state was not durable');
      }
      existing.fulfillment_closed = true;
      // The paid call finished. A Chit settle never grows a separate ingress
      // receipt, so this close is what makes the row citable. A refund-owed
      // row stays unusable for posts and confirms. Assign from the set so a
      // close that names collected evidence cannot hide a refund.
      if (set.arrival_status) existing.arrival_status = set.arrival_status;
      if (set.evidence) existing.evidence = set.evidence;
      const identity = typeof registry.get === 'function' ? registry.get(existing.agent_id) : null;
      return {
        ok: true,
        entry: existing,
        agent_id: existing.agent_id,
        session: identity?.session || null,
        duplicate: true,
        idempotent_replay: false,
        settlement_status: SETTLEMENT_STATUS.SETTLED,
        replay_of: null,
      };
    }
    if (noteReplay !== false) noteIdempotentReplay(existing);
    const identity = typeof registry.get === 'function' ? registry.get(existing.agent_id) : null;
    return {
      ok: true,
      entry: existing,
      agent_id: existing.agent_id,
      session: identity?.session || null,
      duplicate: true,
      idempotent_replay: true,
      settlement_status: SETTLEMENT_STATUS.IDEMPOTENT_REPLAY,
      replay_of: existing.task_id,
    };
  }

  // Reuse a bookable agent_id when the caller presents possession (session).
  // Do not re-allocate an existing live book row.
  let identity = null;
  if (agentId != null && typeof registry.get === 'function') {
    identity = registry.get(agentId);
  }
  if (!identity) {
    identity = registry.allocate({
      taskId: receipt.task_id,
      paymentRef: receipt.payment.ref,
    });
  }
  let closed = null;
  if (shouldCloseClaim(receipt, identity.agent_id, singleUseClaim) && ledger.claims) {
    closed = ledger.claims.settleSync({
      claimId: receipt.claim_id,
      taskId: receipt.task_id,
      paymentRef: receipt.payment.ref,
      receipt,
    });
    if (!closed.ok) {
      return {
        ok: false,
        reason: closed.reason,
        code: closed.code,
        receipt: closed.receipt ?? null,
      };
    }
  }
  let credited;
  try {
    credited = await ledger.append(receipt, {
      payer,
      agentId: identity.agent_id,
      parentRef,
      intentId,
      attemptIndex,
    });
  } catch (err) {
    const stuck = rollbackClaimClose(ledger, closed, receipt);
    if (stuck) throw Object.assign(new Error(stuck.reason), { code: stuck.code, cause: err });
    throw err;
  }
  if (!credited.ok) {
    const stuck = rollbackClaimClose(ledger, closed, receipt);
    if (stuck) return stuck;
    return { ok: false, reason: credited.reason, code: credited.code };
  }
  return {
    ok: true,
    entry: credited.entry,
    agent_id: identity.agent_id,
    session: identity.session,
    duplicate: false,
    idempotent_replay: false,
    settlement_status: SETTLEMENT_STATUS.SETTLED,
    replay_of: null,
  };
}

let _ledger = null;
let _lateLedger = null;

export function setLateIssueLedger(ledger) {
  _lateLedger = ledger || null;
}

export function lateIssueLedger() {
  return _lateLedger;
}

// Writers run one at a time. Dedupe, seq and sign must not interleave across an await.
for (const name of ['append', 'appendInflow', 'appendInflowCorrection', 'recordPolicyBlocked',
  'recordIngestStamp', 'recordBoardEvent', 'recordLateIssue']) {
  const inner = UsageSettledLedger.prototype[name];
  UsageSettledLedger.prototype[name] = function exclusive(...args) {
    const run = (this._serial || Promise.resolve()).then(() => inner.apply(this, args));
    this._serial = run.catch(() => {});
    return run;
  };
}

/** The app ledger when createApp registered one, otherwise the process ledger. */
export async function recordLateIssueReceipt(receipt) {
  const ledger = _lateLedger || getUsageSettledLedger();
  return await ledger.recordLateIssue(receipt);
}

export function getUsageSettledLedger(opts) {
  if (!_ledger) _ledger = new UsageSettledLedger(opts);
  return _ledger;
}

export function resetUsageSettledLedger() {
  _ledger = null;
}
