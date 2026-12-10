/**
 * Pending-anchor statement. A new signed document, not a receipt.
 * The flag is read once at boot. Issued bytes stay on the intake row.
 * This module does not log the statement, the line, the transaction, or the payer.
 */

import { createHash } from 'node:crypto';
import { leafHash } from '../../../packages/cs2-core/merkle/index.js';
import { acceptCoreLine } from '../../chit-sealer/lines.js';
import {
  findLeafByPendingId,
  houseIntakeDir,
  readIntakeLeaves,
  reservePendingStatement,
  storePendingStatement,
  updateLeaf,
} from '../../chit-store/intake.js';
import { committedReceiptForLine, readStoreMaps } from '../../chit-store/store.js';
import { currentIssuerHistory, issuerKeyWindow } from './issuer-history.js';
import { getIssuerKid, signJwsAsync } from './issuer-key.js';
import { getIssuerSigner } from './issuer-signer.js';
import { testSwitchesOn } from './test-switch.js';
import logger from './logger.js';
import { readClosedFlag } from './v13-flags.js';
import { withLock } from './v13-issue.js';
import { servedRecordShape } from './served-record.js';

export const PENDING_STATEMENT_FLAG = 'PENDING_STATEMENT_ENABLED';
export const PENDING_SCHEMA = 'chit402.cs2.pending.v1';
export const PENDING_TYP = 'chit402-pending-anchor+jwt';
export const DEADLINE_FLOOR_SECONDS = 7200;
export const DEADLINE_SECONDS = 10800;
export const ENVELOPE_KEYS = Object.freeze([
  'schema', 'pending_id', 'state', 'anchor_deadline', 'verify_url', 'jws',
]);

const SIGN_TIMEOUT_MS = 2000;
const FORBIDDEN_PAYLOAD_KEYS = Object.freeze([
  'v', 'payload_version', 'task_id', 'receipt_id', 'epoch', 'root',
  'anchor_status', 'payment_finality', 'from', 'log_head',
]);

let booted = false;
let enabled = false;
let deadlineSeconds = DEADLINE_SECONDS;
let refundNow = () => Math.floor(Date.now() / 1000);

export function setRefundClockForTests(fn) {
  if (!testSwitchesOn()) return;
  refundNow = typeof fn === 'function' ? fn : () => Math.floor(Date.now() / 1000);
}

export function assertDeadlineFloor(seconds) {
  if (!Number.isInteger(seconds) || seconds < DEADLINE_FLOOR_SECONDS) {
    const err = new Error('pending statement deadline is below the floor');
    err.code = 'pending_statement_deadline_floor';
    throw err;
  }
}

assertDeadlineFloor(DEADLINE_SECONDS);

export function resetPendingStatementFlagForTests() {
  if (!testSwitchesOn()) return;
  booted = false;
  enabled = false;
}

export function loadPendingStatementFlag(env = process.env) {
  if (booted) return enabled;
  let on = false;
  try {
    on = readClosedFlag(env, PENDING_STATEMENT_FLAG) === true;
  } catch {
    const refused = new Error(`${PENDING_STATEMENT_FLAG} is invalid`);
    refused.code = 'pending_statement_flag_invalid';
    throw refused;
  }
  enabled = on === true;
  booted = true;
  return enabled;
}

export function pendingStatementEnabled() {
  return enabled === true;
}

export function deadlineSecondsForNewStatements() {
  return deadlineSeconds;
}

export function setDeadlineSecondsForNewStatements(seconds) {
  if (!testSwitchesOn()) return;
  assertDeadlineFloor(seconds);
  deadlineSeconds = seconds;
}

export function resetDeadlineSecondsForTests() {
  if (!testSwitchesOn()) return;
  deadlineSeconds = DEADLINE_SECONDS;
}

function refused(code) {
  const err = new Error('pending statement refused');
  err.code = code;
  return err;
}

function lineBytesFromBookedRow(row) {
  const hex = typeof row.line === 'string' ? row.line : '';
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) return null;
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function hexOf(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function addressHex(bytes) {
  const hex = hexOf(bytes);
  if (!/^[0-9a-f]{40}$/.test(hex)) return null;
  return `0x${hex}`;
}

function hashHex(bytes) {
  const hex = hexOf(bytes);
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  return `0x${hex}`;
}

function safeCount(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function withSignTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('pending statement sign timed out');
      err.code = 'pending_statement_sign_timeout';
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

let servedBlockThrows = false;

export function failNextServedBlockForTests() {
  if (!testSwitchesOn()) return;
  servedBlockThrows = true;
}

function servedBlockFromRow(row) {
  try {
    if (servedBlockThrows) {
      servedBlockThrows = false;
      const err = new Error('served_not_built');
      err.code = 'served_not_built';
      throw err;
    }
    if (!row || typeof row.digest !== 'string') return null;
    const block = {
      form: row.form,
      digest: row.digest,
      served_at: row.served_at,
      route: row.route,
    };
    if (!servedRecordShape(block)) return null;
    if (JSON.stringify(block).includes('VALID')) return null;
    return block;
  } catch {
    logger.warn({ code: 'served_not_built' }, 'served record was not built');
    return null;
  }
}

function payloadAllowed(payload) {
  const keys = Object.keys(payload);
  const base = ['schema', 'state', 'pending_id', 'payment', 'finality', 'cs2_leaf_hash', 'hour_start', 'anchor_deadline', 'iat'];
  if (keys.length < base.length || base.some((key, i) => keys[i] !== key)) return false;
  let rest = keys.slice(base.length);
  if (rest[0] === 'served') {
    if (!servedRecordShape(payload.served)) return false;
    rest = rest.slice(1);
  }
  if (rest[0] === 'supersedes') {
    if (typeof payload.supersedes !== 'string' || !/^[0-9a-f]{64}$/.test(payload.supersedes)) return false;
    rest = rest.slice(1);
  }
  if (rest.length !== 0) return false;
  if (FORBIDDEN_PAYLOAD_KEYS.some((key) => Object.prototype.hasOwnProperty.call(payload, key))) return false;
  const paymentKeys = Object.keys(payload.payment || {});
  const paymentWant = ['chain_id', 'tx_hash', 'local_log_index', 'amount', 'pay_to'];
  if (paymentKeys.length !== paymentWant.length || paymentWant.some((key, i) => paymentKeys[i] !== key)) return false;
  if (Object.prototype.hasOwnProperty.call(payload.payment, 'from')) return false;
  const encoded = JSON.stringify(payload);
  if (encoded.includes('VALID_ANCHOR_PENDING') || encoded.includes('VALID')) return false;
  return true;
}

async function signPendingEnvelope(row, verifyUrl, extras = null) {
  const lineBytes = lineBytesFromBookedRow(row);
  if (!lineBytes) throw refused('statement_refused');
  const hashed = leafHash(lineBytes);
  if (!hashed || hashed.ok !== true) throw refused('statement_refused');
  const accepted = acceptCoreLine(lineBytes);
  if (!accepted.ok) throw refused('statement_refused');
  const pay = accepted.payment;
  const blockTime = safeCount(pay.blockTime);
  if (blockTime == null) throw refused('statement_refused');
  const hourStart = Math.floor(blockTime / 3600) * 3600;
  if (Number.isSafeInteger(row.hourStart) && row.hourStart !== hourStart) throw refused('statement_refused');
  const chainId = safeCount(pay.chainId);
  const localLogIndex = safeCount(pay.localLogIndex);
  const txHash = hashHex(pay.txHash);
  const payTo = addressHex(pay.to);
  if (chainId == null || localLogIndex == null || !txHash || !payTo) throw refused('statement_refused');
  if (typeof pay.value !== 'bigint' || pay.value < 0n) throw refused('statement_refused');
  let finality;
  if (row.finality === 'final') finality = 'final';
  else if (row.finality === 'pending' || row.finality == null) finality = 'pending';
  else throw refused('statement_refused');
  if (typeof row.pendingId !== 'string' || !/^[0-9a-f]{32}$/.test(row.pendingId)) throw refused('statement_refused');
  if (typeof verifyUrl !== 'string' || verifyUrl.length === 0 || verifyUrl.length > 300) throw refused('statement_refused');
  if (!verifyUrl.endsWith(`/receipt/${row.pendingId}`)) throw refused('statement_refused');
  const nowSec = Math.floor(Date.now() / 1000);
  const iat = Math.max(nowSec, hourStart);
  const anchorDeadline = hourStart + deadlineSecondsForNewStatements();
  if (!Number.isSafeInteger(anchorDeadline) || !Number.isSafeInteger(iat)) throw refused('statement_refused');
  const history = await currentIssuerHistory();
  const doc = JSON.parse(history.body);
  const kid = getIssuerKid();
  // iat may sit on the block hour when that hour is slightly ahead of this
  // clock. Both instants have to fall inside the key window: the clock must
  // not open a key early, and the clamped iat must not sit after retirement.
  const openedNow = issuerKeyWindow(doc, kid, nowSec);
  if (!openedNow || openedNow.ok !== true) throw refused('statement_sign_failed');
  const openedAt = issuerKeyWindow(doc, kid, iat);
  if (!openedAt || openedAt.ok !== true) throw refused('statement_sign_failed');
  const payload = {
    schema: PENDING_SCHEMA,
    state: 'pending_anchor',
    pending_id: row.pendingId,
    payment: {
      chain_id: chainId,
      tx_hash: txHash,
      local_log_index: localLogIndex,
      amount: pay.value.toString(10),
      pay_to: payTo,
    },
    finality,
    cs2_leaf_hash: hexOf(hashed.hash),
    hour_start: hourStart,
    anchor_deadline: anchorDeadline,
    iat,
  };
  const served = servedBlockFromRow(row);
  if (served) payload.served = served;
  if (testSwitchesOn() && row && row.testBadServedShape === true) {
    payload.served = { form: 'chit402-served-body-v1', digest: 'zz', served_at: 1, route: 'r' };
  }
  if (extras && typeof extras.supersedes === 'string') payload.supersedes = extras.supersedes;
  if (testSwitchesOn() && row && row.testUnknownPayloadKey === true) payload.extra = 'x';
  if (!payloadAllowed(payload)) throw refused('statement_refused');
  let typ = PENDING_TYP;
  if (testSwitchesOn()) {
    try {
      const signer = getIssuerSigner();
      if (typeof signer?.statementTyp === 'string' && signer.statementTyp.length > 0) typ = signer.statementTyp;
    } catch { /* the boot signer is the one that signs */ }
  }
  const signed = await withSignTimeout(signJwsAsync(payload, {
    typ,
    kid,
    jku: null,
    capKind: null,
  }), SIGN_TIMEOUT_MS);
  if (!signed || typeof signed.jws !== 'string' || signed.jws.split('.').length !== 3) {
    throw refused('statement_sign_failed');
  }
  const header = JSON.parse(Buffer.from(signed.jws.split('.')[0], 'base64url').toString('utf8'));
  if (header.alg !== 'ES256' || header.typ !== PENDING_TYP || header.kid !== kid) {
    throw refused('statement_sign_failed');
  }
  return {
    schema: PENDING_SCHEMA,
    pending_id: row.pendingId,
    state: 'pending_anchor',
    anchor_deadline: anchorDeadline,
    verify_url: verifyUrl,
    jws: signed.jws,
  };
}

function alreadyIssued(row) {
  return typeof row?.pendingStatement === 'string' && row.pendingStatement.length > 0;
}

/**
 * Sign once for this payment ref. A reservation or stored statement refuses
 * another signature. The caller persists the handle and writes the 200.
 */
export async function createPendingStatement(row, verifyUrl) {
  if (!row || row.state !== 'pending_anchor' || row.receiptId != null) throw refused('statement_refused');
  const dir = houseIntakeDir();
  if (!dir || typeof row.paymentRef !== 'string') throw refused('statement_refused');
  const reserved = reservePendingStatement(dir, row.paymentRef);
  if (!reserved || reserved.ok !== true) throw refused(reserved?.reason || 'statement_not_stored');
  if (alreadyIssued(reserved.row)) throw refused('statement_exists');
  if (reserved.reason !== 'reserved') throw refused('statement_refused');
  const envelope = await signPendingEnvelope(reserved.row, verifyUrl);
  const bytes = JSON.stringify(envelope);
  const stored = storePendingStatement(dir, row.paymentRef, bytes);
  if (!stored || stored.ok !== true || stored.reason !== 'stored') throw refused('statement_not_stored');
  if (stored.row?.pendingStatement !== bytes) throw refused('statement_not_stored');
  return envelope;
}

/**
 * One new statement after a rebook. The previous statement stays in history.
 * served_at is the stored value. This does not reserve a second signature.
 * @param {object} row
 * @param {string} dir
 */
let supersedeThrows = false;

export function failNextSupersedeForTests() {
  if (!testSwitchesOn()) return;
  supersedeThrows = true;
}

export async function createSupersedingStatement(row, dir) {
  if (pendingStatementEnabled() !== true) return null;
  if (testSwitchesOn() && supersedeThrows) {
    supersedeThrows = false;
    const err = new Error('served_not_built');
    err.code = 'served_not_built';
    throw err;
  }
  if (!alreadyIssued(row)) return null;
  if (typeof dir !== 'string' || dir === '') return null;
  let prior;
  try { prior = JSON.parse(row.pendingStatement); } catch { return null; }
  if (typeof prior?.jws !== 'string' || prior.jws.split('.').length !== 3) return null;
  const verifyUrl = typeof prior.verify_url === 'string' ? prior.verify_url : '';
  let supersedes = createHash('sha256').update(Buffer.from(prior.jws, 'utf8')).digest('hex');
  if (testSwitchesOn() && row.testBadSupersedes === true) supersedes = 'zz';
  let envelope;
  try {
    envelope = await signPendingEnvelope(row, verifyUrl, { supersedes });
  } catch (err) {
    if (err && err.code === 'statement_refused') return null;
    throw err;
  }
  const bytes = JSON.stringify(envelope);
  const priorBytes = row.pendingStatement;
  const wrote = updateLeaf(dir, row.paymentRef, (target) => {
    if (!target || target.pendingStatement !== priorBytes) return;
    if (!Array.isArray(target.statementHistory)) target.statementHistory = [];
    target.statementHistory.push(priorBytes);
    target.pendingStatement = bytes;
  });
  if (!wrote || wrote.ok !== true || wrote.row?.pendingStatement !== bytes) return null;
  return envelope;
}

function envelopeHasServed(envelope) {
  try {
    const jws = envelope && envelope.jws;
    if (typeof jws !== 'string' || jws.split('.').length !== 3) return false;
    const payload = JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
    return !!(payload && payload.served);
  } catch {
    return false;
  }
}

let replaceVisits = 0;

export function replaceVisitsForTests() {
  if (!testSwitchesOn()) return 0;
  return replaceVisits;
}

/**
 * The response did not disclose the salt. Replace the stored statement
 * with one that has no served object. The undisclosed statement is not kept.
 * A statement that already has no served object is not signed again.
 */
export async function replaceStatementDroppingServed(pendingId) {
  if (pendingStatementEnabled() !== true) return null;
  replaceVisits += 1;
  const dir = houseIntakeDir();
  if (!dir || typeof pendingId !== 'string' || !/^[0-9a-f]{32}$/.test(pendingId)) return null;
  const row = findLeafByPendingId(dir, pendingId);
  if (!row || typeof row.paymentRef !== 'string' || typeof row.pendingStatement !== 'string') return null;
  let prior;
  try { prior = JSON.parse(row.pendingStatement); } catch { return null; }
  if (!envelopeHasServed(prior)) return prior;
  const verifyUrl = typeof prior?.verify_url === 'string' ? prior.verify_url : '';
  const copy = { ...row };
  delete copy.digest;
  delete copy.form;
  delete copy.served_at;
  delete copy.route;
  let envelope;
  try {
    envelope = await signPendingEnvelope(copy, verifyUrl);
  } catch {
    return null;
  }
  const bytes = JSON.stringify(envelope);
  const priorBytes = row.pendingStatement;
  if (testSwitchesOn() && row.testReplaceConflict === true) {
    updateLeaf(dir, row.paymentRef, (target) => {
      if (!target) return;
      target.testReplaceConflict = false;
      target.pendingStatement = `${priorBytes} `;
    });
  }
  const wrote = updateLeaf(dir, row.paymentRef, (target) => {
    if (!target || target.pendingStatement !== priorBytes) return;
    delete target.digest;
    delete target.form;
    delete target.served_at;
    delete target.route;
    target.pendingStatement = bytes;
  });
  if (!wrote || wrote.ok !== true || wrote.row?.pendingStatement !== bytes) return null;
  return envelope;
}

/**
 * Flag on, a booked pending row, and this request is the booking request.
 * Anything else, including a stream, returns null so the caller keeps the 202.
 */
export async function prepareHousePendingCompletion({ req, err, failure } = {}) {
  if (pendingStatementEnabled() !== true) return null;
  if (req?.body?.stream) return null;
  if (err?.replay === true) return null;
  if (!failure || failure.status !== 202 || failure.body?.code !== 'pending_anchor') return null;
  if (failure.body?.state === 'reorged') return null;
  const pendingId = typeof err?.pending_id === 'string' ? err.pending_id : '';
  const verifyUrl = typeof err?.verify_url === 'string' ? err.verify_url : '';
  if (!/^[0-9a-f]{32}$/.test(pendingId) || verifyUrl.length === 0) return null;
  try {
    const dir = houseIntakeDir();
    if (!dir) return null;
    const row = findLeafByPendingId(dir, pendingId);
    if (!row || row.state !== 'pending_anchor' || typeof row.line !== 'string') return null;
    if (alreadyIssued(row) || row.statementReserved === true) return null;
    const envelope = await createPendingStatement(row, verifyUrl);
    if (!envelope || envelope.pending_id !== pendingId || envelope.jws == null) return null;
    return { envelope };
  } catch {
    return null;
  }
}

function normTx(value) {
  const raw = String(value || '').toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(raw)) return '';
  return raw;
}

/**
 * Live word for a keyed replay. Null when the flag is off, so a flag-off
 * replay keeps the stored pending_anchor word. Does not return a receipt body.
 */
export function liveStateWord(paymentRef) {
  if (pendingStatementEnabled() !== true) return null;
  try {
    const tx = normTx(String(paymentRef || '').split(':').pop());
    if (!tx) return null;
    const dir = houseIntakeDir();
    if (!dir) return null;
    const loaded = readIntakeLeaves(dir);
    if (!loaded || loaded.ok !== true || !Array.isArray(loaded.leaves)) return null;
    const row = loaded.leaves.find((item) => item && normTx(item.txHash) === tx);
    if (!row) return null;
    if (row.state === 'refund_owed') return 'refund_owed';
    if (row.state === 'reorged') return 'reorged';
    if (row.receiptId != null) return 'released';
    if (row.anchorOverdue === true) return 'anchor_overdue';
    if (row.state === 'pending_anchor') return 'pending_anchor';
    return null;
  } catch {
    return null;
  }
}

function signedAnchorDeadline(row) {
  if (!alreadyIssued(row)) return null;
  let envelope;
  try { envelope = JSON.parse(row.pendingStatement); } catch { return null; }
  const parts = typeof envelope?.jws === 'string' ? envelope.jws.split('.') : [];
  if (parts.length !== 3) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
  const deadline = payload && payload.anchor_deadline;
  if (!Number.isSafeInteger(deadline) || deadline < 0) return null;
  return deadline;
}

/**
 * Under the intake file lock. A committed receipt refuses. A statement row
 * refuses until its signed deadline has passed or the row is flagged overdue.
 */
function refundRefusal(dir, row) {
  if (!row || row.receiptId != null) return 'refused';
  if (row.state === 'refund_owed') return 'refused';
  if (row.state === 'reorged' && row.transferConfirmed !== true) return 'reorg_unconfirmed';
  if (row.state !== 'pending_anchor' && row.state !== 'reorged') return 'refused';
  const maps = readStoreMaps(dir);
  if (!maps || maps.ok !== true) return 'refused';
  if (typeof row.line === 'string' && committedReceiptForLine(maps, row.line)) return 'refused';
  if (!alreadyIssued(row)) return null;
  if (row.anchorOverdue === true) return null;
  const deadline = signedAnchorDeadline(row);
  if (deadline == null) return 'refused';
  if (refundNow() > deadline) return null;
  return 'refused';
}

/**
 * Operator-only, one-way move to refund_owed. No HTTP route and no
 * external caller. Gateway process only: one process, the payment lock,
 * then the intake file lock. A sealed row is refused.
 */
export async function operatorMarkRefundOwed(dir, paymentRef) {
  if (typeof dir !== 'string' || dir === '') return { ok: false, reason: 'refused' };
  if (typeof paymentRef !== 'string' || !/^[0-9a-f]{160}$/.test(paymentRef)) return { ok: false, reason: 'refused' };
  return withLock(paymentRef, async () => {
    let reason = 'refused';
    const wrote = updateLeaf(dir, paymentRef, (row) => {
      reason = refundRefusal(dir, row);
      if (reason) return;
      row.state = 'refund_owed';
    });
    if (!wrote || wrote.ok !== true || !wrote.row || wrote.row.state !== 'refund_owed') {
      return { ok: false, reason: reason || 'refused' };
    }
    return { ok: true };
  });
}

export function leafHashHex(lineBytes) {
  const hashed = leafHash(lineBytes);
  if (!hashed || hashed.ok !== true) return null;
  return hexOf(hashed.hash);
}
