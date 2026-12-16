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
const STATE_DIGITS = /^\d{1,40}$/;
const pendingOwed = new Map();

/** A later request on this route still writes the owed line. */
export const STAMP_OWED_RETRY_MESSAGE = 'Do not pay again. Retry the same request without paying again.';

/** The payment is collected. This route does not write the owed line on a retry. */
export const STAMP_OWED_HELD_MESSAGE = 'Do not pay again.';

/** The owed line for this stamp task still has to be written. */
export function boardStampOverpayPending(taskId) {
  if (!taskId) return null;
  return pendingOwed.get(String(taskId)) || null;
}

function digitAmount(value) {
  return typeof value === 'string' && DIGITS.test(value) ? value : null;
}

function samePayment(entry, paymentRef) {
  if (!entry || paymentRef == null) return false;
  return entry.payment_ref === String(paymentRef);
}

/** A settlement with no payer stays empty. The row payer is not invented. */
export function settlementPayer(settlement) {
  if (!settlement || typeof settlement !== 'object') return null;
  const payer = settlement.payer != null ? settlement.payer : settlement.payerWallet;
  return typeof payer === 'string' && payer ? payer : null;
}

/**
 * A digit amount longer than the state line accepts cannot be recorded.
 * Callers stop before writing the stamp row.
 */
export function ensureSettledAmountFits(stamp) {
  if (stamp?.waived === true) return;
  const amount = stamp?.settlement?.amount;
  if (typeof amount !== 'string' || !DIGITS.test(amount) || STATE_DIGITS.test(amount)) return;
  if (BigInt(amount) <= FEE) return;
  const err = new Error('settled amount was not recorded');
  err.code = 'overpay_amount';
  throw err;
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
  if (!STATE_DIGITS.test(paidText)) {
    const err = new Error('settled amount was not recorded');
    err.code = 'overpay_amount';
    throw err;
  }
  const settled = paid.toString();
  const excess = (paid - FEE).toString();
  const knownPayer = typeof payer === 'string' && payer ? payer : null;
  const refText = paymentRef != null ? String(paymentRef) : null;
  pendingOwed.set(id, { settled, excess, payer: knownPayer, paymentRef: refText });
  try {
    const recorded = markOverpayOwed(ledger, {
      taskId: id,
      settled,
      excess,
      payer: knownPayer,
      paymentRef: refText,
    });
    if (recorded && recorded.ok === true) pendingOwed.delete(id);
    return recorded;
  } catch (err) {
    if (err && err.code === 'persist_failed') err.owed_line = true;
    else pendingOwed.delete(id);
    throw err;
  }
}

/**
 * A stamp row was stored and the state line was not.
 * The default text is for a route whose retry writes the line.
 * A route that does not write the line on retry passes the held message.
 * @param {unknown} err
 * @param {string} [baseUrl]
 * @param {string} [message]
 */
export function stampOverpayPersistHold(err, baseUrl = '', message = STAMP_OWED_RETRY_MESSAGE) {
  if (!err || err.code !== 'persist_failed' || err.owed_line !== true) return null;
  try { noteRefundPersistFailure(); } catch { /* the response stays the retry hold */ }
  const paymentRef = typeof err.payment_ref === 'string' && err.payment_ref ? err.payment_ref : null;
  const logFields = { code: 'refund_state_persist_failed' };
  if (paymentRef) {
    logFields.payment_ref_hash = crypto.createHash('sha256').update(paymentRef).digest('hex');
  }
  try { logger.error(logFields, 'book refund state was not durable'); } catch { /* the response stays the retry hold */ }
  let held;
  try {
    held = collectedStampHold('book_persist_failed', paymentRef, { publicBaseUrl: baseUrl || '' });
  } catch {
    held = { ok: false, status: 409, error: 'book_persist_failed', code: 'book_persist_failed' };
  }
  held.retryAfter = 5;
  held.message = message;
  return held;
}

/** A restarted process does not keep the in-memory owed map. */
export function resetBoardStampOverpayMemoryForTests() {
  pendingOwed.clear();
}
