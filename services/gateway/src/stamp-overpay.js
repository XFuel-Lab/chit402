/**
 * Board stamp payments above the fee.
 * The stamp row keeps the fee as its amount. One state line records the
 * amount paid and the difference above the fee, the same way a register stamp does.
 * A waived stamp, a missing settlement, a non-digit amount, or a payment
 * equal to the fee records nothing. A duplicate write for a different
 * payment does not record on that row.
 */
import crypto from 'crypto';
import logger from './logger.js';
import { collectedStampHold } from './hold-handle.js';
import { STAMP_FEE_UNITS } from './pricing.js';
import { markOverpayOwed, noteRefundPersistFailure } from './usage-settled.js';

const FEE = BigInt(STAMP_FEE_UNITS);
const DIGITS = /^\d+$/;

function digitAmount(value) {
  return typeof value === 'string' && DIGITS.test(value) ? value : null;
}

function samePayment(entry, paymentRef) {
  if (!entry || paymentRef == null) return false;
  return entry.payment_ref === String(paymentRef);
}

function stampTaskId(ledger, { written, paymentRef, taskId }) {
  if (!written) return null;
  if (written.ok === true && written.duplicate === true) {
    const entry = written.entry;
    if (!samePayment(entry, paymentRef)) return null;
    if (entry.event !== 'board_stamp') return null;
    return entry.task_id || null;
  }
  if (written.ok === true) {
    return written.entry?.task_id || taskId || null;
  }
  if (written.code === 'duplicate_ref') {
    if (!ledger || typeof ledger.findByRef !== 'function' || paymentRef == null) return null;
    const entry = ledger.findByRef(String(paymentRef));
    if (!entry || entry.event !== 'board_stamp') return null;
    if (!samePayment(entry, paymentRef)) return null;
    return entry.task_id || null;
  }
  return null;
}

/**
 * Record the paid amount and the difference above the fee after a stamp row
 * write. Returns null when there is nothing to record. persist_failed throws.
 * @param {object} ledger
 * @param {{
 *   written?: object|null,
 *   waived?: boolean,
 *   paidAmount?: string|null,
 *   payer?: string|null,
 *   paymentRef?: string|null,
 *   taskId?: string|null,
 * }} spec
 */
export function recordBoardStampOverpay(ledger, {
  written = null,
  waived = false,
  paidAmount = null,
  payer = null,
  paymentRef = null,
  taskId = null,
} = {}) {
  const id = stampTaskId(ledger, { written, paymentRef, taskId });
  if (!id) return null;
  if (waived === true) return null;
  const paidText = digitAmount(paidAmount);
  if (!paidText) return null;
  const paid = BigInt(paidText);
  if (paid <= FEE) return null;
  const settled = paid.toString();
  const excess = (paid - FEE).toString();
  const knownPayer = typeof payer === 'string' && payer ? payer : null;
  return markOverpayOwed(ledger, {
    taskId: id,
    settled,
    excess,
    payer: knownPayer,
    paymentRef: paymentRef != null ? String(paymentRef) : null,
  });
}

/**
 * A stamp row was stored and the state line was not. The payer retries the
 * same request and is not told to pay again.
 * @param {unknown} err
 * @param {string} [baseUrl]
 */
export function stampOverpayPersistHold(err, baseUrl = '') {
  if (!err || err.code !== 'persist_failed') return null;
  noteRefundPersistFailure();
  const paymentRef = typeof err.payment_ref === 'string' && err.payment_ref ? err.payment_ref : null;
  const logFields = { code: 'refund_state_persist_failed' };
  if (paymentRef) {
    logFields.payment_ref_hash = crypto.createHash('sha256').update(paymentRef).digest('hex');
  }
  logger.error(logFields, 'book refund state was not durable');
  const held = collectedStampHold('book_persist_failed', paymentRef, { publicBaseUrl: baseUrl || '' });
  held.retryAfter = 5;
  held.message = 'Do not pay again. Retry the same request without paying again.';
  return held;
}
