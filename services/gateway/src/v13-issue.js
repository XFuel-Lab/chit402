/**
 * House receipt issuance. Flags off calls buildReceipt and returns those
 * bytes. Flags on admit a final EIP-3009 payment once and book the leaf.
 * closeHour mints the epoch. The contract pin is the mainnet constant.
 * A request body cannot replace it.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LAYOUT, encodeLine, authorizationKey } from '../../../packages/cs2-core/line/index.mjs';
import { SAMPLE } from '../../../packages/cs2-core/line/sample.mjs';
import { bookAdmits } from '../../chit-sealer/close.js';
import { MAINNET_USDC, assertLivePin, mainnetPin, normHex } from '../../chit-sealer/mainnet-pin.js';
import {
  legacyVerifyUrl,
  lookupLegacyPayment,
  taskHasLegacyJws,
  trackOf,
} from './legacy-for-payment.js';
import { acceptCoreLine } from '../../chit-sealer/lines.js';
import {
  bookAwaiting,
  bookHeldBatch,
  bookLeaf,
  findByPaymentRef,
  houseIntakeDir,
  intakeWriteIsPermanent,
  openIntake,
  publicFinality,
  readIntakeLeaves,
  readOwnedPending,
  setHouseIntakeDir,
  noteServedFields,
  writeRefund,
} from '../../chit-store/intake.js';
import { decisionHoldResult } from './x402-flags.js';
import { buildReceipt } from './receipt.js';
import {
  assertV13Boot,
  issuanceEnabled,
  mainnetSealerEnabled,
  storeEnabled,
} from './v13-flags.js';
import { sendCheckpointKms } from './checkpoint-kms.js';
import { testSwitchesOn } from './test-switch.js';
import { SERVED_NOT_BUILT } from './served-record.js';
import { boundCheckpointAttempt, checkpointKmsTimeoutMs } from '../../chit-sealer/kms-secp256k1.js';

const tails = new Map();
const pendings = new Map();
let houseRuntime = null;
let houseIssueCalls = 0;

/** Server-side v13 deps. Not read from a request body. */
export function setV13Runtime(next) {
  houseRuntime = next && typeof next === 'object' ? next : null;
  const dir = houseRuntime && houseRuntime.store && typeof houseRuntime.store.dir === 'string'
    ? houseRuntime.store.dir
    : '';
  setHouseIntakeDir(dir);
}

export function readV13Runtime() {
  return houseRuntime;
}

function note(input, code) {
  const sink = input && input.log;
  if (typeof sink === 'function') sink({ code });
  else if (Array.isArray(sink)) sink.push({ code });
}

const healSeen = new Set();
const HEAL_BUDGET = 50;

export function resetHouseState() {
  tails.clear();
  pendings.clear();
  houseIssueCalls = 0;
  healSeen.clear();
}

export function houseIssueCallsForTest() {
  return houseIssueCalls;
}

export function paymentIsFinal(blockNumber, finalizedNumber) {
  if (typeof blockNumber !== 'number' || typeof finalizedNumber !== 'number') return false;
  if (!Number.isSafeInteger(blockNumber) || !Number.isSafeInteger(finalizedNumber)) return false;
  if (blockNumber < 0 || finalizedNumber < 0) return false;
  return blockNumber <= finalizedNumber;
}

export function houseAuthorizationKey(payment) {
  if (!payment || typeof payment !== 'object') return { ok: false, reason: 'bad_type' };
  return authorizationKey({
    chainId: payment.chainId,
    token: payment.token,
    authorizer: payment.authorizer,
    nonce: payment.nonce,
  });
}

function closed(status, code) {
  const body = { error: code, code };
  return { status, body, bytes: Buffer.from(JSON.stringify(body)) };
}

function notFound() {
  const body = { error: 'not_found' };
  return { status: 404, body, bytes: Buffer.from(JSON.stringify(body)) };
}

function verifyRoot(baseUrl) {
  return baseUrl ? String(baseUrl).replace(/\/$/, '') : 'http://127.0.0.1';
}

/**
 * Public stage for a house row that is not sealed. Terminal, released, and
 * sealed rows stay unstaged so older bodies keep their bytes.
 */
function publicStage(row) {
  if (!row) return null;
  if (row.state === 'awaiting_block' && row.line == null && row.receiptId == null) return 'awaiting_block';
  if (row.state === 'pending_anchor' && typeof row.line === 'string' && row.receiptId == null) return 'awaiting_finality';
  return null; // terminal and released bodies stay unstaged
}

function attachStage(body, row) {
  if (!body || typeof body !== 'object') return body;
  const stage = publicStage(row);
  if (stage !== 'awaiting_block' && stage !== 'awaiting_finality') return body;
  return { ...body, stage };
}

function stampHeld(held, row) {
  if (!held || !held.body) return held;
  const body = attachStage(held.body, row);
  if (body === held.body) return held;
  held.body = body;
  held.bytes = Buffer.from(JSON.stringify(body));
  return held;
}

function holdResponse(kind, keyHex, baseUrl, finality = 'pending', pendingId = null) {
  const id = typeof pendingId === 'string' && /^[0-9a-f]{32}$/.test(pendingId)
    ? pendingId
    : randomBytes(16).toString('hex');
  const verifyUrl = `${verifyRoot(baseUrl)}/receipt/${id}`;
  const terminal = kind === 'refund_owed' || kind === 'not_settled';
  const held = decisionHoldResult({
    code: terminal ? 'settle_failed' : 'settle_pending',
    holdClass: terminal ? 'terminal' : 'resolvable',
    pendingId: id,
    verifyUrl,
  });
  const body = {
    error: kind === 'not_settled' ? 'not_settled' : kind,
    code: kind === 'not_settled' ? 'not_settled' : kind,
    state: kind,
    pending_id: id,
    verify_url: verifyUrl,
    finality: finality === 'final' ? 'final' : 'pending',
  };
  if (kind === 'refund_owed') body.status = 'refund_owed';
  if (kind === 'not_settled') body.retryable = false;
  const status = kind === 'not_settled' ? 409 : held.status;
  return {
    status,
    retryAfter: terminal ? null : 30,
    paid: true,
    body,
    bytes: Buffer.from(JSON.stringify(body)),
  };
}

function hexField(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function textField(bytes) {
  const buf = Buffer.from(bytes);
  const end = buf.indexOf(0);
  return buf.subarray(0, end === -1 ? buf.length : end).toString('utf8');
}

/** New line bytes after a reorg re-includes the same transfer in another block. */
export function rebuildHouseLine(line, overrides) {
  const bytes = line instanceof Uint8Array ? line : null;
  if (!bytes) return null;
  const accepted = acceptCoreLine(bytes);
  if (!accepted.ok) return null;
  const pay = accepted.payment;
  const content = accepted.content;
  const encoded = encodeLine({
    payment: {
      chainId: pay.chainId.toString(),
      blockHash: overrides.blockHash,
      blockNumber: overrides.blockNumber,
      blockTime: (overrides.blockTime != null ? BigInt(overrides.blockTime) : pay.blockTime).toString(),
      txIndex: overrides.txIndex != null ? Number(overrides.txIndex) : Number(pay.txIndex),
      localLogIndex: overrides.localLogIndex != null ? Number(overrides.localLogIndex) : Number(pay.localLogIndex),
      txHash: hexField(pay.txHash),
      token: hexField(pay.token),
      from: hexField(pay.from),
      to: hexField(pay.to),
      value: pay.value.toString(),
      method: Number(pay.method),
      authorizer: hexField(pay.authorizer),
      nonce: hexField(pay.nonce),
      saltP: hexField(pay.saltP),
    },
    content: {
      uuid: hexField(content.uuid),
      sellerIdHash: hexField(content.sellerIdHash),
      sellerKeyId: hexField(content.sellerKeyId),
      requestMethod: Number(content.requestMethod),
      uriDigest: hexField(content.uriDigest),
      uriPrefix: textField(content.uriPrefix),
      contentDigest: hexField(content.contentDigest),
      responseDigest: hexField(content.responseDigest),
      saltC: hexField(content.saltC),
    },
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  if (!encoded.ok) return null;
  const next = new Uint8Array(encoded.line);
  next.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
  return next;
}

function intakeDirOf(input) {
  if (input?.store && typeof input.store.dir === 'string' && input.store.dir !== '') return input.store.dir;
  return input?.dir || '';
}

function intakeIo(input) {
  return input?.intakeIo || fs;
}

function tokenHash(token) {
  return createHash('sha256').update(String(token)).digest();
}

function bindingFile(dir) {
  return path.join(dir, 'auth-bindings.json');
}

function readRows(dir) {
  const file = bindingFile(dir);
  if (!fs.existsSync(file)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || parsed.v !== 1 || !parsed.rows || typeof parsed.rows !== 'object') return null;
  return parsed.rows;
}

function writeRows(dir, rows) {
  fs.mkdirSync(dir, { recursive: true });
  const file = bindingFile(dir);
  const tmp = `${file}.tmp`;
  const text = JSON.stringify({ v: 1, rows });
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function bindAuthorization(dir, keyHex, row) {
  const rows = readRows(dir);
  if (rows == null) {
    const err = new Error('bindings unreadable');
    err.code = 'store_not_committed';
    throw err;
  }
  if (rows[keyHex]) return rows[keyHex];
  rows[keyHex] = row;
  writeRows(dir, rows);
  return row;
}

function rowById(dir, receiptId) {
  const rows = readRows(dir);
  if (!rows) return null;
  const keys = Object.keys(rows);
  for (let i = 0; i < keys.length; i += 1) {
    if (rows[keys[i]].receiptId === receiptId) return rows[keys[i]];
  }
  return null;
}

function callerMatches(row, caller) {
  if (!row || !caller || typeof caller.bookId !== 'string' || typeof caller.token !== 'string') return false;
  if (row.bookId !== caller.bookId) return false;
  const got = tokenHash(caller.token);
  const want = Buffer.from(row.tokenHash, 'hex');
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

const INTAKE_BOOK_ATTEMPTS = 10;
const INTAKE_BOOK_WAIT_MS = 50;

function delayMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const INTAKE_COLLECT_MESSAGE = 'Payment collected; the receipt is not ready yet. Resending the same payment header may return it for a short time and never charges again. Do not pay again.';

function intakeBusy(input) {
  note(input, 'intake_not_booked');
  const body = {
    error: {
      code: 'intake_not_booked',
      type: 'server_error',
      message: INTAKE_COLLECT_MESSAGE,
    },
    code: 'intake_not_booked',
    message: INTAKE_COLLECT_MESSAGE,
    retryable: false,
    paid: true,
  };
  return {
    status: 503,
    retryAfter: 1,
    paid: true,
    body,
    bytes: Buffer.from(JSON.stringify(body)),
  };
}

function intakeUnavailable(input) {
  note(input, 'intake_unavailable');
  const body = {
    error: { code: 'intake_unavailable', type: 'server_error' },
    code: 'intake_unavailable',
    retryable: false,
    paid: true,
  };
  return {
    status: 503,
    retryAfter: null,
    paid: true,
    body,
    bytes: Buffer.from(JSON.stringify(body)),
  };
}

function permanentStore(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.permanent === true) return true;
  const cause = err.cause;
  if (!cause || typeof cause !== 'object') return false;
  if (intakeWriteIsPermanent(cause) !== true) return false;
  if (cause.code === 'intake_not_booked') return false;
  return true;
}

// bookAwaiting returns intake_not_booked and keeps the cause on a local error.
// Watch the io so a real store error is still visible to bookPaid.
function watchStoreIo(io) {
  const seen = { err: null };
  if (!io || typeof io !== 'object') return { io, seen };
  const wrapped = Object.create(io);
  for (const name of ['mkdirSync', 'chmodSync', 'openSync', 'fchmodSync', 'writeSync', 'fsyncSync', 'closeSync', 'renameSync']) {
    if (typeof io[name] !== 'function') continue;
    wrapped[name] = function watched(...args) {
      try {
        return io[name].apply(io, args);
      } catch (err) {
        seen.err = err;
        throw err;
      }
    };
  }
  return { io: wrapped, seen };
}

function storeOutage(err) {
  return !!(err && typeof err === 'object' && err.code !== 'intake_not_booked');
}

async function bookPaid(run) {
  let last = null;
  for (let attempt = 0; attempt < INTAKE_BOOK_ATTEMPTS; attempt += 1) {
    try {
      last = run();
    } catch (err) {
      if (permanentStore(err)) return { ok: false, reason: 'intake_unavailable' };
      if (!err || err.code !== 'intake_not_booked') throw err;
      last = { ok: false, reason: 'intake_not_booked' };
    }
    if (last && last.ok === true) return last;
    if (last && (last.reason === 'intake_unavailable' || last.permanent === true)) {
      return { ok: false, reason: 'intake_unavailable' };
    }
    if (!last || last.reason !== 'intake_not_booked') return last;
    if (attempt + 1 < INTAKE_BOOK_ATTEMPTS) await delayMs(INTAKE_BOOK_WAIT_MS);
  }
  return last;
}

export async function withLock(key, fn) {
  const prev = tails.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  tails.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

let houseContentThrows = false;
let houseContentGeneric = false;
let noteWriteFails = false;
let lastServedBookFlags = null;

export function failNextHouseContentForTests(generic = false) {
  if (!testSwitchesOn()) return;
  houseContentThrows = true;
  houseContentGeneric = generic === true;
}

export function failNextNoteServedForTests() {
  if (!testSwitchesOn()) return;
  noteWriteFails = true;
}

export function servedBookFlagsForTests() {
  if (!testSwitchesOn()) return null;
  return lastServedBookFlags;
}

function rememberServedBookFlags(task) {
  if (!testSwitchesOn() || !task || !task.meta) return;
  lastServedBookFlags = {
    servedFault: task.meta.servedFault === true,
    servedForLine: task.meta.servedForLine,
  };
}

/** A new booking only. Replay and rebook do not write served fields. */
export function acceptServedNote(booked) {
  return booked && booked.ok === true && booked.replay !== true && booked.rebooked !== true;
}

export function acceptServedNoteForTests(booked) {
  if (!testSwitchesOn()) return false;
  return acceptServedNote(booked);
}

function houseContent(servedDigest) {
  const hex = (n) => randomBytes(n).toString('hex');
  const content = {
    ...SAMPLE.content,
    uuid: hex(16),
    sellerIdHash: hex(32),
    sellerKeyId: '00'.repeat(32),
    uriDigest: hex(32),
    contentDigest: hex(32),
    responseDigest: hex(32),
    saltC: hex(32),
  };
  if (typeof servedDigest === 'string' && /^[0-9a-f]{64}$/.test(servedDigest)) {
    if (houseContentThrows) {
      houseContentThrows = false;
      if (houseContentGeneric) {
        houseContentGeneric = false;
        throw new Error('boom');
      }
      const err = new Error(SERVED_NOT_BUILT);
      err.code = SERVED_NOT_BUILT;
      throw err;
    }
    content.contentDigest = servedDigest;
  }
  return content;
}

function coreLine(payment, servedDigest) {
  const encoded = encodeLine({
    payment,
    content: houseContent(servedDigest),
    sigma: { alg: 1, sigma: `${'00'.repeat(31)}01${'00'.repeat(31)}01` },
  });
  if (!encoded.ok) {
    const err = new Error('bad line');
    err.code = 'bad_line';
    err.reason = encoded.reason;
    throw err;
  }
  const line = new Uint8Array(encoded.line);
  // A core line has a zero sigma. This sealer does not attach a seller signature.
  line.fill(0, LAYOUT.sigma, LAYOUT.sigma + LAYOUT.sigmaBytes);
  return line;
}

function legacyResponse(task, receiptOpts) {
  return buildReceipt(task, receiptOpts || {});
}

async function armSealer(input) {
  if (input.client && typeof input.client.send === 'function') {
    const timeoutMs = checkpointKmsTimeoutMs(input.env || {});
    try {
      await boundCheckpointAttempt(timeoutMs, () => sendCheckpointKms(input.client, {
        name: 'GetPublicKey',
        input: { KeyId: String(input.env?.CHIT_CHECKPOINT_KMS_KEY_ID || '') },
      }, { abortSignal: AbortSignal.timeout(timeoutMs) }));
    } catch (err) {
      if (err?.code === 'checkpoint_sign_unavailable') throw err;
      const refused = new Error('checkpoint sign unavailable');
      refused.code = 'checkpoint_sign_unavailable';
      throw refused;
    }
    return;
  }
  if (typeof input.onSealer === 'function') await input.onSealer();
}

/**
 * @param {object} input
 */
async function armIfSealer(env, input) {
  if (mainnetSealerEnabled(env) === true) await armSealer(input);
}

/**
 * A booked row stays one line. bookLeaf refuses a second line. A conflict
 * is the stored answer, never a refund of a live row.
 */
function recallBooked(input, intake, existing, keyHex, observation, payment, txIndex, localLogIndex) {
  const blockHash = String(observation.blockHash || '').replace(/^0x/, '').toLowerCase();
  const txHash = String(observation.txHash || '').toLowerCase().split(':').pop().replace(/^0x/, '');
  let line;
  try {
    line = coreLine({
      ...payment,
      blockHash,
      blockNumber: observation.blockNumber,
      blockTime: observation.blockTime,
      txIndex,
      localLogIndex,
      txHash,
      saltP: randomBytes(32).toString('hex'),
    });
  } catch {
    return answerRow(input, existing, keyHex);
  }
  let booked;
  try {
    booked = bookLeaf(intake, {
      paymentRef: keyHex,
      line,
      caller: input.caller,
      hourStart: observation.hourStart,
      finality: 'pending',
      paymentHash: input.paymentHash,
      txHash,
    });
  } catch {
    return answerRow(input, existing, keyHex);
  }
  if (booked && booked.reason === 'not_owner') return notFound();
  const fresh = findByPaymentRef(intake, keyHex) || existing;
  return { ...answerRow(input, fresh, keyHex), replay: true };
}

function houseIssuanceOpen(env) {
  return issuanceEnabled(env || {}) === true;
}

export async function issueHouseReceipt(input) {
  houseIssueCalls += 1;
  const env = input.env || {};
  if (houseIssuanceOpen(env) !== true) {
    if (mainnetSealerEnabled(env) === true || storeEnabled(env) === true) {
      assertV13Boot(env, input.pin || mainnetPin());
    }
    await armIfSealer(env, input);
    const body = await legacyResponse(input.task, input.receiptOpts);
    return { status: 200, body, bytes: Buffer.from(JSON.stringify(body)) };
  }
  assertV13Boot(env, input.pin || mainnetPin());
  return issueV13(input);
}

function bindHold(dir, keyHex, caller, held) {
  bindAuthorization(dir, keyHex, {
    receiptId: held.body.pending_id,
    bookId: caller.bookId,
    tokenHash: tokenHash(caller.token).toString('hex'),
    receipt: held.body,
    bytes: held.bytes.toString('utf8'),
    pendingId: held.body.pending_id,
    state: held.body.state,
  });
}

function rereadPaidIntake(input, keyHex) {
  try {
    const intake = openIntake(intakeDirOf(input), { io: intakeIo(input) });
    const existing = findByPaymentRef(intake, keyHex);
    if (existing) return liveHold(input, keyHex, existing);
  } catch {
    return intakeUnavailable(input);
  }
  return intakeUnavailable(input);
}

function liveHold(input, keyHex, row) {
  if (houseRowRetired(row)) return retiredAnswer(row);
  const kind = row.state === 'not_settled' ? 'not_settled' : 'pending_anchor';
  const held = holdResponse(kind, keyHex, input.baseUrl, publicFinality(row), row.pendingId);
  if (row.state === 'reorged') {
    held.body.state = 'reorged';
    held.body.code = 'pending_anchor';
    held.bytes = Buffer.from(JSON.stringify(held.body));
  }
  return stampHeld(held, row);
}

function refundWithoutId(input) {
  note(input, 'refund_owed');
  const body = { error: 'refund_owed', code: 'refund_owed', state: 'refund_owed', status: 'refund_owed' };
  return {
    status: 409,
    retryAfter: null,
    paid: true,
    body,
    bytes: Buffer.from(JSON.stringify(body)),
  };
}

function refundOwed(input, keyHex) {
  let row = null;
  try {
    const intake = openIntake(intakeDirOf(input), { io: intakeIo(input) });
    const existing = findByPaymentRef(intake, keyHex);
    if (existing && existing.state !== 'refund_owed') {
      row = existing;
    } else {
      const written = writeRefund(intake, {
        paymentRef: keyHex,
        caller: input.caller,
        hourStart: input.observation?.hourStart,
        paymentHash: input.paymentHash,
      });
      row = written && written.ok && written.row && written.row.state === 'refund_owed' ? written.row : null;
    }
  } catch {
    note(input, 'refund_owed');
    try {
      const intake = openIntake(intakeDirOf(input), { io: intakeIo(input) });
      row = findByPaymentRef(intake, keyHex);
    } catch {
      row = null;
    }
  }
  if (row && row.state !== 'refund_owed') return liveHold(input, keyHex, row);
  if (!row || row.state !== 'refund_owed') return refundWithoutId(input);
  const held = holdResponse('refund_owed', keyHex, input.baseUrl, 'pending', row.pendingId);
  try {
    if (input.dir && input.caller) bindHold(input.dir, keyHex, input.caller, held);
  } catch {
    note(input, 'refund_owed');
  }
  note(input, 'refund_owed');
  return held;
}

export function releasedReceipt(store, row) {
  if (!store || !row || !row.receiptId || row.epoch == null) return null;
  if (!store.epochs || typeof store.epochs.get !== 'function' || !store.receipts) return null;
  const epoch = store.epochs.get(String(row.epoch));
  const receipt = store.receipts.get(row.receiptId);
  if (!epoch || epoch.released !== true || !receipt) return null;
  return {
    v: 13,
    schema: 'chit402.cs2.receipt.v1',
    id: receipt.id,
    bookId: receipt.bookId,
    epoch: epoch.epoch,
    hourStart: epoch.hourStart,
    size: epoch.size,
    root: epoch.root,
    stateRoot: epoch.stateRoot,
    index: receipt.index,
    line: receipt.line,
    proof: receipt.proof,
    epochProof: receipt.epochProof,
    paymentProof: receipt.paymentProof,
    saltedBook: receipt.saltedBook,
    slotKey: receipt.slotKey,
    slotValue: receipt.slotValue,
    slotProof: receipt.slotProof,
  };
}

/** Terminal state written by the close-path retire pass. */
export function houseRowRetired(row) {
  return !!(row && row.state === 'retired');
}

function retiredAnswer(row) {
  const body = {
    state: 'retired',
    code: 'retired',
    reason: row && row.retiredReason,
    receipt_url: legacyVerifyUrl(row && row.txHash),
  };
  return { status: 410, paid: true, body, bytes: Buffer.from(JSON.stringify(body)), retryAfter: null };
}

function answerRow(input, row, keyHex) {
  if (!row) return null;
  if (houseRowRetired(row)) return retiredAnswer(row);
  if (row.state === 'not_settled') {
    const body = attachStage({
      error: { code: 'not_settled', type: 'server_error' },
      code: 'not_settled',
      state: 'not_settled',
      retryable: false,
      pending_id: row.pendingId,
      finality: publicFinality(row),
    }, row);
    return { status: 409, paid: true, body, bytes: Buffer.from(JSON.stringify(body)) };
  }
  const released = releasedReceipt(input.store, row);
  if (released) {
    const body = attachStage(released, row);
    return { status: 200, body, bytes: Buffer.from(JSON.stringify(body)) };
  }
  if (row.state === 'reorged') {
    const held = holdResponse('pending_anchor', keyHex, input.baseUrl, 'pending', row.pendingId);
    held.body.state = 'reorged';
    held.body.code = 'pending_anchor';
    held.bytes = Buffer.from(JSON.stringify(held.body));
    const stamped = stampHeld(held, row);
    return { ...stamped, replay: true };
  }
  const kind = row.state === 'refund_owed' ? 'refund_owed' : 'pending_anchor';
  const held = holdResponse(kind, keyHex, input.baseUrl, publicFinality(row), row.pendingId);
  return { ...stampHeld(held, row), replay: true };
}

/** Replay answer for a booked house row. No inference. */
export function answerStoredHouseRow(row, baseUrl) {
  if (!row) return null;
  const runtime = readV13Runtime();
  const answered = answerRow({ store: runtime && runtime.store, baseUrl: baseUrl || '' }, row, row.paymentRef);
  if (!answered) return null;
  return {
    status: answered.status,
    body: answered.body,
    retryAfter: answered.retryAfter ?? (answered.status === 202 ? 30 : null),
  };
}

async function issueV13(input) {
  const pin = input.pin || mainnetPin();
  assertLivePin(pin);
  if (input.bodyPin || input.requestPin) {
    return closed(400, 'verify_failed');
  }
  let paid = false;
  try {
    const observation = input.observation && typeof input.observation === 'object' ? input.observation : {};
    if (typeof input.rpc === 'function' && observation.finalizedNumber == null) {
      await input.rpc();
    }
    const payment = input.payment;
    const key = houseAuthorizationKey(payment);
    if (!key.ok) return closed(400, 'verify_failed');
    if (Number(payment.chainId) !== 8453) return closed(400, 'verify_failed');
    if (normHex(payment.token) !== normHex(MAINNET_USDC).replace(/^0x/, '')) {
      return closed(400, 'verify_failed');
    }
    const fromHex = typeof payment.from === 'string' ? payment.from.trim().replace(/^0x/i, '') : '';
    const fromIsAddress = /^[0-9a-fA-F]{40}$/.test(fromHex);
    if (fromIsAddress && input.store && typeof input.store.bookRecord === 'function' && input.caller && payment && payment.from) {
      const admitted = bookAdmits(input.store, input.caller.bookId, payment.from);
      if (!admitted.ok) {
        const body = { code: 'house_wallet_refused' };
        return { status: 200, paid: false, body, bytes: Buffer.from(JSON.stringify(body)) };
      }
    }
    if (!issuanceRuntimeReady(input)) {
      const err = new Error('v13 boot refused');
      err.code = 'v13_boot_refused';
      throw err;
    }
    paid = true;
    const txIndex = observation.txIndex == null ? null : observation.txIndex;
    const localLogIndex = observation.localLogIndex == null ? null : observation.localLogIndex;
    const blockReady = observation.blockNumber != null
      && observation.blockHash
      && observation.blockTime != null
      && txIndex != null
      && localLogIndex != null;
    if (!blockReady) {
      const dir = input.dir;
      if (!dir) return refundOwed(input, key.hex);
      return await withLock(key.hex, async () => {
        let intake;
        try {
          intake = openIntake(intakeDirOf(input), { io: intakeIo(input) });
        } catch {
          return rereadPaidIntake(input, key.hex);
        }
        const watch = watchStoreIo(intake.io);
        const parked = await bookPaid(() => {
          watch.seen.err = null;
          const result = bookAwaiting({ ...intake, io: watch.io }, {
            paymentRef: key.hex,
            caller: input.caller,
            paymentHash: input.paymentHash,
            txHash: observation.txHash || null,
          });
          if (result && result.ok !== true && result.reason === 'intake_not_booked' && storeOutage(watch.seen.err)) {
            const err = new Error('intake not booked');
            err.code = 'intake_not_booked';
            err.cause = watch.seen.err;
            throw err;
          }
          return result;
        });
        if (!parked || parked.ok !== true || !parked.row || typeof parked.row.pendingId !== 'string') {
          if (parked && parked.reason === 'intake_not_booked') return intakeBusy(input);
          if (parked && parked.reason === 'intake_unavailable') return intakeUnavailable(input);
          return refundOwed(input, key.hex);
        }
        return stampHeld(
          holdResponse('pending_anchor', key.hex, input.baseUrl, 'pending', parked.row.pendingId),
          parked.row,
        );
      });
    }
    const dir = input.dir;
    if (!dir) return refundOwed(input, key.hex);
    return await withLock(key.hex, async () => {
      if (typeof input.beforeBook === 'function') await input.beforeBook();
      let intake;
      try {
        intake = openIntake(intakeDirOf(input), { io: intakeIo(input) });
      } catch (err) {
        note(input, 'intake_unavailable');
        void err;
        return rereadPaidIntake(input, key.hex);
      }
      const existing = findByPaymentRef(intake, key.hex);
      if (existing && existing.state === 'pending_anchor' && typeof existing.line === 'string' && blockReady) {
        return recallBooked(input, intake, existing, key.hex, observation, payment, txIndex, localLogIndex);
      }
      if (existing && !(existing.state === 'awaiting_block' && blockReady)) {
        return answerRow(input, existing, key.hex);
      }
      const blockHash = String(observation.blockHash || '').replace(/^0x/, '').toLowerCase();
      const txHash = String(observation.txHash || '').toLowerCase().split(':').pop().replace(/^0x/, '');
      const linePayment = {
        ...payment,
        blockHash,
        blockNumber: observation.blockNumber,
        blockTime: observation.blockTime,
        txIndex,
        localLogIndex,
        txHash,
        saltP: randomBytes(32).toString('hex'),
      };
      let line;
      try {
        line = coreLine(linePayment, input.servedDigest);
      } catch (err) {
        const coded = err && err.code === SERVED_NOT_BUILT;
        const generic = !err || err.code == null;
        if (typeof input.servedDigest === 'string' && (coded || generic)) {
          if (input.task && input.task.meta) {
            input.task.meta.servedFault = true;
            input.task.meta.servedForLine = false;
            rememberServedBookFlags(input.task);
            input.servedDigest = null;
          }
          try {
            line = coreLine({ ...linePayment, saltP: randomBytes(32).toString('hex') });
          } catch (again) {
            note(input, 'intake_not_booked');
            void again;
            return refundOwed(input, key.hex);
          }
        } else {
          note(input, 'intake_not_booked');
          void err;
          return refundOwed(input, key.hex);
        }
      }
      const booked = await bookPaid(() => bookLeaf(intake, {
        paymentRef: key.hex,
        line,
        caller: input.caller,
        hourStart: observation.hourStart,
        finality: 'pending',
        paymentHash: input.paymentHash,
        txHash,
      }));
      const freshBooking = acceptServedNote(booked);
      if (freshBooking && input.task?.meta?.servedFault !== true && typeof input.servedDigest === 'string') {
        try {
          let noted = null;
          if (noteWriteFails) {
            noteWriteFails = false;
            noted = { ok: false };
          } else {
            noted = noteServedFields(intakeDirOf(input), key.hex, input.task && input.task.meta && input.task.meta.served);
          }
          const wrote = noted && noted.ok === true && noted.row && noted.row.digest === input.servedDigest;
          if (!wrote && input.task && input.task.meta) {
            input.task.meta.servedFault = true;
            rememberServedBookFlags(input.task);
          }
        } catch (err) {
          note(input, 'served_not_built');
          if (input.task && input.task.meta) {
            input.task.meta.servedFault = true;
            rememberServedBookFlags(input.task);
          }
          void err;
        }
      }
      if (!booked || booked.ok !== true) {
        if (booked && booked.reason === 'intake_not_booked') return intakeBusy(input);
        if (booked && booked.reason === 'intake_unavailable') return intakeUnavailable(input);
        note(input, booked && booked.reason === 'not_owner' ? 'not_owner' : 'intake_not_booked');
        if (booked && booked.reason === 'not_owner') return notFound();
        return refundOwed(input, key.hex);
      }
      if (booked.row && booked.row.receiptId && booked.row.epoch != null) {
        const answered = answerRow(input, booked.row, key.hex);
        if (answered.status === 200) return answered;
      }
      const kind = booked.row && booked.row.state === 'refund_owed'
        ? 'refund_owed'
        : (booked.row && booked.row.state === 'not_settled' ? 'not_settled' : 'pending_anchor');
      const held = stampHeld(
        holdResponse(kind, key.hex, input.baseUrl, publicFinality(booked.row), booked.row && booked.row.pendingId),
        booked.row,
      );
      try {
        bindHold(dir, key.hex, input.caller, held);
      } catch (err) {
        note(input, 'intake_not_booked');
        void err;
      }
      return { ...held, replay: booked.replay === true };
    });
  } catch (err) {
    note(input, paid ? 'refund_owed' : 'verify_failed');
    void err;
    if (!paid) return closed(400, 'verify_failed');
    const key = houseAuthorizationKey(input.payment || {});
    if (!key.ok) return refundOwed(input, '00'.repeat(80));
    return refundOwed(input, key.hex);
  }
}

function holdFromIntake(row) {
  if (!row) return null;
  if (row.state === 'refund_owed') {
    const body = {
      error: 'refund_owed',
      code: 'refund_owed',
      state: 'refund_owed',
      status: 'refund_owed',
      pending_id: row.pendingId,
    };
    return { status: 409, body, bytes: Buffer.from(JSON.stringify(body)) };
  }
  const body = {
    error: 'pending_anchor',
    code: 'pending_anchor',
    state: 'pending_anchor',
    pending_id: row.pendingId,
  };
  return { status: 202, body, bytes: Buffer.from(JSON.stringify(body)) };
}

export function readHouse(input) {
  const dirs = [];
  if (typeof input?.storeDir === 'string' && input.storeDir) dirs.push(input.storeDir);
  if (input?.store && typeof input.store.dir === 'string') dirs.push(input.store.dir);
  if (typeof input?.dir === 'string' && input.dir) dirs.push(input.dir);
  for (let i = 0; i < dirs.length; i += 1) {
    const owned = readOwnedPending(dirs[i], input.receiptId, input.caller);
    if (owned) return holdFromIntake(owned);
  }
  const pending = pendings.get(input.receiptId);
  if (pending && pending.open === true) {
    if (!input.caller || pending.bookId !== input.caller.bookId) return notFound();
    const body = { error: 'settle_pending', code: 'settle_pending', pending_id: input.receiptId };
    return { status: 202, body, bytes: Buffer.from(JSON.stringify(body)) };
  }
  const row = rowById(input.dir, input.receiptId);
  if (!callerMatches(row, input.caller)) return notFound();
  if (row.receipt?.state === 'pending_anchor' || row.receipt?.state === 'refund_owed') {
    const status = row.receipt.state === 'refund_owed' ? 409 : 202;
    return { status, body: row.receipt, bytes: Buffer.from(row.bytes, 'utf8') };
  }
  return { status: 200, body: row.receipt, bytes: Buffer.from(row.bytes, 'utf8') };
}

function storedPendingEnvelope(row) {
  if (typeof row?.pendingStatement !== 'string' || row.pendingStatement.length === 0) return null;
  let parsed;
  try { parsed = JSON.parse(row.pendingStatement); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  const want = ['schema', 'pending_id', 'state', 'anchor_deadline', 'verify_url', 'jws'];
  if (keys.length !== want.length || want.some((key) => !Object.prototype.hasOwnProperty.call(parsed, key))) return null;
  if (parsed.schema !== 'chit402.cs2.pending.v1' || parsed.state !== 'pending_anchor') return null;
  if (parsed.pending_id !== row.pendingId) return null;
  if (typeof parsed.jws !== 'string' || parsed.jws.split('.').length !== 3) return null;
  if (!Number.isSafeInteger(parsed.anchor_deadline)) return null;
  if (typeof parsed.verify_url !== 'string') return null;
  return {
    schema: parsed.schema,
    pending_id: parsed.pending_id,
    state: parsed.state,
    anchor_deadline: parsed.anchor_deadline,
    verify_url: parsed.verify_url,
    jws: parsed.jws,
  };
}

function headerDigest(header) {
  if (typeof header !== 'string' || header.length === 0) return null;
  return createHash('sha256').update(header, 'utf8').digest('hex');
}

const PUBLIC_PENDING_ID = /^[0-9a-f]{32}$/;

function paymentHolder(row, paymentHeader) {
  try {
    const digest = headerDigest(paymentHeader);
    return typeof row.paymentHash === 'string' && typeof digest === 'string'
      && row.paymentHash.length === digest.length
      && timingSafeEqual(Buffer.from(row.paymentHash), Buffer.from(digest));
  } catch {
    return false;
  }
}

const PUBLIC_VERIFY_CMD = 'npx chit402-verify &lt;receipt-file&gt;';

function idLine(pendingId) {
  return `ID ${pendingId}`;
}

/**
 * Fixed page lines for one public claim. The id is the 32-hex pending id
 * from that claim. Nothing else from the row is written here.
 */
function publicPageLines(kind, pendingId) {
  if (kind === 'anchored') {
    return [
      idLine(pendingId),
      'Anchor: anchored',
      'Chit402 reports this receipt is anchored on Base.',
      `Check it yourself: ${PUBLIC_VERIFY_CMD}`,
    ];
  }
  return [
    idLine(pendingId),
    'Anchor: not anchored yet',
    'Chit402 reports this payment has no anchored receipt yet.',
    'Reload this page.',
    `${PUBLIC_VERIFY_CMD} (the payer holds the file)`,
  ];
}

/**
 * Public anchor claim for one intake row. Anchored, or not anchored yet.
 * The JSON body and the HTML lines both come from this function.
 * A bad pending id has no public claim. A retired row keeps the retired answer.
 * Every other non-released row uses the same pending body. finality on that
 * body is the word pending.
 */
export function publicAnchorClaim(row, released) {
  if (!row || typeof row.pendingId !== 'string' || !PUBLIC_PENDING_ID.test(row.pendingId)) return null;
  if (houseRowRetired(row)) {
    const answer = retiredAnswer(row);
    return { kind: 'retired', status: answer.status, retryAfter: null, body: answer.body };
  }
  const finality = publicFinality(row);
  if (released) {
    return {
      kind: 'anchored',
      status: 200,
      retryAfter: null,
      body: attachStage({ state: 'released', finality, pending_id: row.pendingId }, row),
      lines: publicPageLines('anchored', row.pendingId),
    };
  }
  return {
    kind: 'pending',
    status: 202,
    retryAfter: 30,
    body: { state: 'pending_anchor', finality: 'pending', pending_id: row.pendingId },
    lines: publicPageLines('pending', row.pendingId),
  };
}

/** Render the claim lines. The pending id is checked before it is written. */
export function renderPublicAnchorPage(claim) {
  if (!claim || (claim.kind !== 'anchored' && claim.kind !== 'pending')) return null;
  const id = claim.body && claim.body.pending_id;
  if (typeof id !== 'string' || !PUBLIC_PENDING_ID.test(id)) return null;
  const expectedState = claim.kind === 'anchored' ? 'released' : 'pending_anchor';
  if (!claim.body || claim.body.state !== expectedState) return null;
  const lines = claim.lines;
  if (!Array.isArray(lines) || lines.length === 0 || lines[0] !== idLine(id)) return null;
  let inner = '';
  for (const line of lines) {
    if (typeof line !== 'string') return null;
    inner += `<p>${line}</p>`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Chit402 receipt</title></head><body>${inner}</body></html>`;
}

function gatePendingId(pendingId) {
  return typeof pendingId === 'string' && PUBLIC_PENDING_ID.test(pendingId);
}

function leafOnLeaves(leaves, pendingId) {
  let found = null;
  for (const row of leaves) {
    if (row && row.pendingId === pendingId) found = row;
  }
  return found;
}

function loadHouseRow(receiptId) {
  if (!gatePendingId(receiptId)) return null;
  const dir = houseIntakeDir();
  if (!dir) return null;
  const loaded = readIntakeLeaves(dir);
  if (!loaded || loaded.ok !== true || !Array.isArray(loaded.leaves)) return null;
  return leafOnLeaves(loaded.leaves, receiptId);
}

/**
 * GET /receipt/:id for a v13 pending id. Unknown ids return null so the
 * public receipt route keeps today's 404. The receipt body is only for the
 * payment-header holder. The public claim is the same for the page and for
 * a caller without that header.
 */
export function serveHousePending({ receiptId, paymentHeader } = {}) {
  let row = null;
  try {
    row = loadHouseRow(receiptId);
  } catch {
    return null;
  }
  if (!row) return null;
  const holder = paymentHolder(row, paymentHeader);
  if (houseRowRetired(row)) {
    const answer = retiredAnswer(row);
    answer.publicClaim = publicAnchorClaim(row, false);
    return answer;
  }
  const finality = publicFinality(row);
  if (row.state === 'not_settled') {
    if (!holder) {
      const claim = publicAnchorClaim(row, false);
      return { status: claim.status, retryAfter: claim.retryAfter, body: claim.body, publicClaim: claim };
    }
    return {
      status: 409,
      body: attachStage({
        code: 'not_settled',
        state: 'not_settled',
        retryable: false,
        pending_id: row.pendingId,
        finality,
      }, row),
      publicClaim: publicAnchorClaim(row, false),
    };
  }
  let released = null;
  try {
    const runtime = readV13Runtime();
    released = releasedReceipt(runtime && runtime.store, row);
  } catch {
    return null;
  }
  const claim = publicAnchorClaim(row, !!released);
  if (released && holder) return { status: 200, body: attachStage(released, row), publicClaim: claim };
  if (!holder) return { status: claim.status, retryAfter: claim.retryAfter, body: claim.body, publicClaim: claim };
  const state = row.state === 'reorged' ? 'reorged' : (row.state === 'refund_owed' ? 'refund_owed' : 'pending_anchor');
  const body = attachStage({ state, finality, pending_id: row.pendingId }, row);
  const envelope = storedPendingEnvelope(row);
  if (envelope) body.chit402_pending = envelope;
  return {
    status: state === 'refund_owed' ? 409 : 202,
    retryAfter: state === 'refund_owed' ? null : 30,
    body,
    publicClaim: claim,
  };
}

/**
 * by-tx may name a pending id only when that intake row is released.
 * An unreadable intake is not released.
 */
export function v13ByTxRedirectAllowed(pendingId) {
  try {
    if (!gatePendingId(pendingId)) return false;
    const dir = houseIntakeDir();
    if (!dir) return false;
    const loaded = readIntakeLeaves(dir);
    if (!loaded || loaded.ok !== true || !Array.isArray(loaded.leaves)) return false;
    const row = leafOnLeaves(loaded.leaves, pendingId);
    if (!row || houseRowRetired(row)) return false;
    const runtime = readV13Runtime();
    return releasedReceipt(runtime && runtime.store, row) != null;
  } catch {
    return false;
  }
}

export function pendingOpen(id) {
  const row = pendings.get(id);
  return !!(row && row.open === true);
}

function issuanceRuntimeReady(input) {
  if (!input || typeof input !== 'object') return false;
  if (!input.store || typeof input.store.commitEpoch !== 'function') return false;
  if (typeof input.dir !== 'string' || input.dir === '') return false;
  if (!input.client || typeof input.client.send !== 'function') return false;
  if (typeof input.send !== 'function') return false;
  if (!input.caller || typeof input.caller.bookId !== 'string' || input.caller.bookId === '') return false;
  if (typeof input.caller.token !== 'string' || input.caller.token === '') return false;
  return true;
}

export function clearPending(id) {
  const row = pendings.get(id);
  if (row) row.open = false;
}

/**
 * Local HTTP entry. Pin fields on the body are refused. addressOf is not
 * taken from the body. The caller is the authenticated party on the request.
 */
export async function handleHouse(request, ctx) {
  const body = request?.body && typeof request.body === 'object' ? request.body : {};
  if (Object.prototype.hasOwnProperty.call(body, 'pin')
    || Object.prototype.hasOwnProperty.call(body, 'codeHash')
    || Object.prototype.hasOwnProperty.call(body, 'checkpoint')
    || Object.prototype.hasOwnProperty.call(body, 'anchor')) {
    return closed(400, 'verify_failed');
  }
  const next = { ...ctx, addressOf: undefined, bodyPin: undefined, requestPin: undefined };
  if (request.method === 'GET') {
    return readHouse({
      dir: ctx.dir,
      store: ctx.store,
      receiptId: request.receiptId,
      caller: request.caller,
    });
  }
  return issueHouseReceipt({
    ...next,
    task: body.task,
    receiptOpts: body.receiptOpts,
    payment: body.payment,
    observation: body.observation,
    caller: request.caller,
  });
}

function paymentFromHeader(paymentHeader, challenge) {
  let auth = {};
  try {
    const decoded = JSON.parse(Buffer.from(String(paymentHeader || ''), 'base64').toString('utf8'));
    auth = decoded?.payload?.authorization || decoded?.authorization || {};
  } catch {
    auth = {};
  }
  const fixed = (value, bytes) => {
    const raw = String(value || '').trim().toLowerCase().replace(/^0x/, '');
    if (!raw || raw.length > bytes * 2 || !/^[0-9a-f]+$/.test(raw)) return '';
    return raw.padStart(bytes * 2, '0');
  };
  return {
    chainId: 8453,
    token: fixed(challenge?.asset, 20),
    authorizer: fixed(auth.from, 20),
    nonce: fixed(auth.nonce, 32),
    from: fixed(auth.from, 20),
    to: fixed(auth.to || challenge?.payTo, 20),
    value: auth.value || challenge?.amount,
    method: 1,
  };
}

function spentPayment(rec) {
  const settlement = rec && rec.settlement;
  if (!settlement || typeof settlement !== 'object' || settlement.rejected) return null;
  const hex = (value, bytes) => {
    const raw = String(value || '').trim().toLowerCase().replace(/^0x/, '');
    if (!raw || raw.length > bytes * 2 || !/^[0-9a-f]+$/.test(raw)) return '';
    return raw.padStart(bytes * 2, '0');
  };
  const authorizer = hex(settlement.authorizer, 20);
  const nonce = hex(settlement.authNonce, 32);
  const token = hex(settlement.token, 20);
  const to = hex(settlement.payTo, 20);
  const value = settlement.amount != null && settlement.amount !== '' ? String(settlement.amount) : '';
  if (!authorizer || !nonce || !token || !to || value === '') return null;
  if (normHex(token) !== normHex(MAINNET_USDC).replace(/^0x/, '')) return null;
  if (Number(settlement.chainId) !== 8453) return null;
  return {
    chainId: 8453,
    token,
    authorizer,
    nonce,
    from: authorizer,
    to,
    value,
    method: 1,
  };
}

function spentLegacy(settlement) {
  const tx = settlement && (settlement.txRef || settlement.txHash);
  if (!tx) return 'skip';
  let found = null;
  try { found = lookupLegacyPayment(tx); } catch { return 'retry'; }
  if (!found || typeof found !== 'object') return false;
  const task = found.task || null;
  const ledger = found.ledgerRow || found.ledger || null;
  if (taskHasLegacyJws(task)) return 'skip';
  if ((task || ledger) && trackOf(task, ledger) !== 'v13') return 'skip';
  return false;
}

function healLeafSpec(runtime, payment, observation, paymentHash) {
  const fromHex = typeof payment.from === 'string' ? payment.from.trim().replace(/^0x/i, '') : '';
  if (/^[0-9a-fA-F]{40}$/.test(fromHex) && runtime.store && typeof runtime.store.bookRecord === 'function') {
    const admitted = bookAdmits(runtime.store, runtime.caller.bookId, payment.from);
    if (!admitted.ok) return { later: true };
  }
  const txIndex = observation.txIndex == null ? null : observation.txIndex;
  const localLogIndex = observation.localLogIndex == null ? null : observation.localLogIndex;
  const blockReady = observation.blockNumber != null
    && observation.blockHash
    && observation.blockTime != null
    && txIndex != null
    && localLogIndex != null;
  const txHash = String(observation.txHash || '').toLowerCase().split(':').pop().replace(/^0x/, '');
  if (!blockReady) {
    return {
      awaiting: true,
      paymentRef: houseAuthorizationKey(payment).hex,
      caller: runtime.caller,
      paymentHash,
      txHash: txHash || null,
    };
  }
  const blockHash = String(observation.blockHash || '').replace(/^0x/, '').toLowerCase();
  const line = coreLine({
    ...payment,
    blockHash,
    blockNumber: observation.blockNumber,
    blockTime: observation.blockTime,
    txIndex,
    localLogIndex,
    txHash,
    saltP: randomBytes(32).toString('hex'),
  });
  return {
    paymentRef: houseAuthorizationKey(payment).hex,
    line,
    caller: runtime.caller,
    hourStart: observation.hourStart,
    finality: 'pending',
    paymentHash,
    txHash,
  };
}

/**
 * Book settled payments that have no intake leaf.
 * At most HEAL_BUDGET bookings, in one intake rewrite.
 * The dedupe key is the house authorization key. This does not settle.
 * A payment that already has a signed legacy receipt, or a legacy-track task, is skipped.
 */
export async function healUnbookedSettlements({ challenges, env, io } = {}) {
  const none = { booked: 0, skipped: 0 };
  const flags = env || process.env;
  if (houseIssuanceOpen(flags) !== true) return none;
  try { assertV13Boot(flags, mainnetPin()); } catch { return none; }
  const runtime = readV13Runtime();
  if (!issuanceRuntimeReady(runtime)) return none;
  if (!challenges || typeof challenges.listSpent !== 'function') return none;
  const rows = challenges.listSpent() || [];
  const dir = runtime.store && typeof runtime.store.dir === 'string' && runtime.store.dir !== ''
    ? runtime.store.dir
    : runtime.dir;
  const loaded = readIntakeLeaves(dir, io);
  if (!loaded || loaded.ok !== true) return none;
  const have = new Set();
  for (const leaf of loaded.leaves || []) {
    if (leaf && typeof leaf.paymentRef === 'string') have.add(leaf.paymentRef);
  }
  const specs = [];
  const marks = [];
  let skipped = 0;
  for (const rec of rows) {
    const mark = rec && typeof rec.nonce === 'string' ? rec.nonce : '';
    if (mark && healSeen.has(mark)) { skipped += 1; continue; }
    const payment = spentPayment(rec);
    if (!payment) {
      if (mark) healSeen.add(mark);
      skipped += 1;
      continue;
    }
    const settlement = rec.settlement;
    const legacy = spentLegacy(settlement);
    if (legacy === 'skip') {
      if (mark) healSeen.add(mark);
      skipped += 1;
      continue;
    }
    if (legacy === 'retry') {
      // Not remembered. Stopping the scan here would hide a later row behind a retry prefix.
      skipped += 1;
      continue;
    }
    const key = houseAuthorizationKey(payment);
    if (!key.ok || have.has(key.hex)) {
      if (mark) healSeen.add(mark);
      skipped += 1;
      continue;
    }
    const observation = settlement.observation && typeof settlement.observation === 'object'
      ? settlement.observation
      : { txHash: settlement.txRef || null };
    const paymentHash = typeof settlement.paymentHash === 'string' ? settlement.paymentHash : null;
    let spec = null;
    try { spec = healLeafSpec(runtime, payment, observation, paymentHash); } catch { spec = null; }
    // Admission and a throwing lookup can succeed on a later tick. A line the
    // encoder refuses cannot, so only that row is remembered.
    if (spec && spec.later === true) {
      skipped += 1;
      continue;
    }
    if (!spec) {
      if (mark) healSeen.add(mark);
      skipped += 1;
      continue;
    }
    specs.push(spec);
    marks.push(mark);
    have.add(key.hex);
    if (specs.length >= HEAL_BUDGET) break;
  }
  if (specs.length === 0) return { booked: 0, skipped };
  let results = [];
  try {
    const intake = openIntake(dir, { io: io || fs });
    results = bookHeldBatch(intake, specs);
  } catch {
    return { booked: 0, skipped };
  }
  let booked = 0;
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    if (result && result.ok === true && result.replay !== true) {
      booked += 1;
      if (marks[i]) healSeen.add(marks[i]);
    }
  }
  return { booked, skipped };
}

/** Book an awaiting row once the block fields are known. Same pending id. */
export async function resumeAwaitingHouse({
  row, observation, paymentHeader, challenge, baseUrl, payment, caller, beforeBook, intakeIo, env,
}) {
  const runtime = readV13Runtime();
  if (!runtime || !runtime.store || !runtime.caller) return null;
  const supplied = payment && typeof payment === 'object';
  const built = supplied ? payment : paymentFromHeader(paymentHeader, challenge);
  const who = supplied && caller ? caller : runtime.caller;
  return issueHouseReceipt({
    env: env || process.env,
    observation,
    payment: built,
    paymentHash: row?.paymentHash || null,
    baseUrl,
    store: runtime.store,
    dir: runtime.dir,
    caller: who,
    client: runtime.client,
    send: runtime.send,
    beforeBook,
    intakeIo,
  });
}
