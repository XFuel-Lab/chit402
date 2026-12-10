/**
 * Durable pending-hour intake.
 *
 * One leaf per payment ref. The write is temp + fsync + rename, the same
 * bar as the sealer journal and the store. The owner is bound after the
 * payment verifies. A different caller with the public id gets nothing.
 * closeHour is the only reader that turns a booked leaf into an epoch.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acceptCoreLine } from '../chit-sealer/lines.js';

export const INTAKE_FILE = 'pending-intake.json';

const PAYMENT_REF = /^[0-9a-f]{160}$/;
const LINE_HEX = /^[0-9a-f]{2048}$/;
const PENDING_ID = /^[0-9a-f]{32}$/;
const LOCK_BODY = /^([0-9]+):([0-9]+|-):([0-9a-f]{16})$/;
const LOCK_GRACE_MS = 30000;
const START_UNKNOWN = '-';

function refuseBooked() {
  const err = new Error('intake not booked');
  err.code = 'intake_not_booked';
  return err;
}

const TRANSIENT_WRITE_CODES = new Set([
  'EIO',
  'ENOSPC',
  'EAGAIN',
  'EWOULDBLOCK',
  'EBUSY',
  'ETIMEDOUT',
  'EDEADLK',
  'ENOLCK',
]);

// A settled payment retries a write that can succeed later. Permission and a
// read-only filesystem cannot. Anything else stays non-retryable.
export function intakeWriteIsPermanent(err) {
  if (!err || typeof err !== 'object') return true;
  if (err.code === 'intake_not_booked') return false;
  if (TRANSIENT_WRITE_CODES.has(err.code)) return false;
  if (err.syscall === 'rename' || err.syscall === 'fsync') return false;
  return true;
}

function refusePermanent(cause) {
  const err = refuseBooked();
  err.permanent = intakeWriteIsPermanent(cause);
  if (cause) err.cause = cause;
  return err;
}

function procStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = text.lastIndexOf(')');
    if (end < 0) return null;
    const start = text.slice(end + 1).trim().split(/\s+/)[19];
    return /^[0-9]+$/.test(start || '') ? start : null;
  } catch {
    return null;
  }
}

function lockHolderAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === 'EPERM');
  }
}

function startTimeReused(pid, start) {
  // '0' and '-' mean the writer could not read a start time. A reader that
  // can read /proc must not treat that live holder as a pid reuse.
  if (start == null || start === START_UNKNOWN || start === '0') return false;
  const current = procStartTime(pid);
  if (current == null || current === '0') return false;
  return current !== start;
}

function parseLockBody(text) {
  const raw = String(text ?? '').trim();
  if (raw === '') return { kind: 'empty' };
  const full = LOCK_BODY.exec(raw);
  if (full) {
    const pid = Number(full[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: 'unparsed' };
    return { kind: 'full', pid, start: full[2], token: full[3] };
  }
  if (/^[0-9]+$/.test(raw)) {
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid) || pid <= 0) return { kind: 'unparsed' };
    return { kind: 'legacy', pid };
  }
  return { kind: 'unparsed' };
}

function lockMtime(io, file) {
  try {
    const st = typeof io.statSync === 'function' ? io.statSync(file) : null;
    if (st && Number.isFinite(st.mtimeMs)) return st.mtimeMs;
  } catch { /* missing or unreadable: treat as fresh */ }
  return Date.now();
}

function holderIsStale(parsed, mtimeMs) {
  if (!parsed || parsed.kind === 'empty' || parsed.kind === 'unparsed') {
    return Date.now() - mtimeMs >= LOCK_GRACE_MS;
  }
  if (!lockHolderAlive(parsed.pid)) return true;
  if (parsed.kind === 'full' && startTimeReused(parsed.pid, parsed.start)) return true;
  // A pid-only lock whose pid is still alive is never reclaimed, even when
  // the file is older than LOCK_GRACE_MS. A dead pid is stale immediately.
  return false;
}

function readHolder(io, file) {
  try {
    return parseLockBody(String(io.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function ourLockBody() {
  const read = procStartTime(process.pid);
  const start = read && read !== '0' ? read : START_UNKNOWN;
  const token = randomBytes(8).toString('hex');
  return { body: `${process.pid}:${start}:${token}`, token };
}

function sameParsed(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'full') return left.pid === right.pid && left.start === right.start && left.token === right.token;
  if (left.kind === 'legacy') return left.pid === right.pid;
  return left.kind === 'empty';
}

function foreignGate(lockFile, ownGateToken) {
  let text = null;
  try { text = fs.readFileSync(`${lockFile}.gate`, 'utf8'); } catch { return false; }
  const parsed = parseLockBody(text);
  if (!parsed || parsed.kind === 'empty' || parsed.kind === 'unparsed') return false;
  if (holderIsStale(parsed, lockMtime(fs, `${lockFile}.gate`))) return false;
  if (ownGateToken && parsed.kind === 'full' && parsed.token === ownGateToken) return false;
  return true;
}

function publishLock(io, lockFile, body, ownGateToken) {
  if (typeof io.openSync !== 'function' || typeof io.linkSync !== 'function') throw refuseBooked();
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  const buf = Buffer.from(body);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tmp = `${lockFile}.${process.pid}.${randomBytes(8).toString('hex')}.lck`;
    let fd = null;
    try {
      fd = io.openSync(tmp, flags, 0o600);
      if (typeof io.writeSync === 'function') io.writeSync(fd, buf, 0, buf.length);
      if (typeof io.fsyncSync === 'function') io.fsyncSync(fd);
      if (typeof io.closeSync === 'function') io.closeSync(fd);
      fd = null;
    } catch (err) {
      if (fd != null && typeof io.closeSync === 'function') {
        try { io.closeSync(fd); } catch { /* already closed */ }
      }
      try { if (typeof io.unlinkSync === 'function') io.unlinkSync(tmp); } catch { /* leftover is not the lock */ }
      if (err && err.code === 'EEXIST' && attempt < 7) continue;
      if (err && err.code === 'EEXIST') throw refuseBooked();
      throw refusePermanent(err);
    }
    try {
      if (foreignGate(lockFile, ownGateToken)) {
        try { if (typeof io.unlinkSync === 'function') io.unlinkSync(tmp); } catch { /* leftover is not the lock */ }
        throw refuseBooked();
      }
      io.linkSync(tmp, lockFile);
    } catch (err) {
      try { if (typeof io.unlinkSync === 'function') io.unlinkSync(tmp); } catch { /* leftover is not the lock */ }
      if (err && err.code === 'intake_not_booked') throw err;
      if (err && err.code === 'EEXIST') return false;
      throw refusePermanent(err);
    }
    try { if (typeof io.unlinkSync === 'function') io.unlinkSync(tmp); } catch { /* lock is already linked */ }
    return true;
  }
  throw refuseBooked();
}

function restoreQuarantine(io, quarantine, lockFile) {
  try {
    io.linkSync(quarantine, lockFile);
    unlinkPath(io, quarantine);
    return true;
  } catch {
    // The path holds another body. Leave that body and the quarantine.
    // Only a stale body may be unlinked. A live body is never moved aside.
    return false;
  }
}

function claimStale(io, lockFile) {
  if (typeof io.renameSync !== 'function' || typeof io.linkSync !== 'function') return false;
  const observed = readLockText(io, lockFile);
  const seen = observed == null ? null : parseLockBody(observed);
  if (!seen || !holderIsStale(seen, lockMtime(io, lockFile))) return false;
  const quarantine = `${lockFile}.stale.${randomBytes(8).toString('hex')}`;
  try {
    io.renameSync(lockFile, quarantine);
  } catch {
    return false;
  }
  const movedText = readLockText(io, quarantine);
  const moved = movedText == null ? null : parseLockBody(movedText);
  // The renamed body has to be the stale one we observed. A different token
  // is a live holder that published into the window. Put it back and refuse.
  const identity = seen.kind === 'unparsed'
    ? observed != null && movedText != null && String(observed).trim() === String(movedText).trim()
    : sameParsed(seen, moved);
  if (!identity) {
    restoreQuarantine(io, quarantine, lockFile);
    return false;
  }
  if (moved && holderIsStale(moved, lockMtime(io, quarantine))) {
    try { if (typeof io.unlinkSync === 'function') io.unlinkSync(quarantine); } catch { /* path is already free */ }
    return true;
  }
  restoreQuarantine(io, quarantine, lockFile);
  return false;
}

function readLockText(io, file) {
  if (io && typeof io.readFileSync === 'function') {
    try { return String(io.readFileSync(file, 'utf8')); } catch { /* the caller may be failing every later read */ }
  }
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function moveAside(io, from, to) {
  if (io && typeof io.renameSync === 'function') {
    try { io.renameSync(from, to); return true; } catch { /* not moved */ }
  }
  try { fs.renameSync(from, to); return true; } catch { return false; }
}

function unlinkPath(io, file) {
  try {
    if (io && typeof io.unlinkSync === 'function') io.unlinkSync(file);
    else fs.unlinkSync(file);
  } catch { /* already gone */ }
}

function releaseHeld(io, lockFile, token) {
  const quarantine = `${lockFile}.stale.${randomBytes(8).toString('hex')}`;
  const moved = moveAside(io, lockFile, quarantine);
  const held = moved ? quarantine : lockFile;
  const text = readLockText(io, held);
  const parsed = text == null ? null : parseLockBody(text);
  const owned = !!(parsed && parsed.kind === 'full' && parsed.token === token);
  if (!moved) {
    if (!owned) return;
    unlinkPath(io, lockFile);
    return;
  }
  if (owned) {
    unlinkPath(io, quarantine);
    return;
  }
  try {
    if (io && typeof io.linkSync === 'function') io.linkSync(quarantine, lockFile);
    else fs.linkSync(quarantine, lockFile);
    unlinkPath(io, quarantine);
  } catch { /* next holder already published: leave the quarantine */ }
}

function tryPublish(io, file, body) {
  try { return publishLock(io, file, body); } catch { return false; }
}

function acquireGate(io, gateFile) {
  if (!io || typeof io.linkSync !== 'function') return null;
  const issued = ourLockBody();
  let published = tryPublish(io, gateFile, issued.body);
  if (!published) {
    const held = readHolder(io, gateFile);
    if (!held || !holderIsStale(held, lockMtime(io, gateFile))) return null;
    if (!claimStale(io, gateFile)) return null;
    published = tryPublish(io, gateFile, issued.body);
    if (!published) return null;
  }
  const release = () => releaseHeld(io, gateFile, issued.token);
  release.token = issued.token;
  return release;
}

function quarantineNames(io, lockFile) {
  const dir = path.dirname(lockFile);
  const prefix = `${path.basename(lockFile)}.stale.`;
  let names = null;
  try {
    names = typeof io.readdirSync === 'function' ? io.readdirSync(dir) : fs.readdirSync(dir);
  } catch { return []; }
  if (!Array.isArray(names)) return [];
  return names.filter((name) => typeof name === 'string' && name.startsWith(prefix));
}

function restoreLiveQuarantine(io, lockFile, releasedToken) {
  // The path is already free. A live body left in quarantine is still writing.
  // Put it back before the gate drops. A dead body stays where it is.
  if (readLockText(io, lockFile) != null) return;
  if (typeof io.linkSync !== 'function') return;
  for (const name of quarantineNames(io, lockFile)) {
    const file = path.join(path.dirname(lockFile), name);
    const text = readLockText(io, file);
    const parsed = text == null ? null : parseLockBody(text);
    if (!parsed || (parsed.kind !== 'full' && parsed.kind !== 'legacy')) continue;
    if (parsed.kind === 'full' && parsed.token === releasedToken) continue;
    if (holderIsStale(parsed, lockMtime(io, file))) continue;
    try {
      io.linkSync(file, lockFile);
      unlinkPath(io, file);
    } catch { /* the path was taken: leave this quarantine */ }
    return;
  }
}

function dropOurLock(io, lockFile, token) {
  if (!io) return;
  // Hold the gate across the rename so a live holder is not uncovered while
  // we check the moved body. A busy gate still releases; it must not pin our lock.
  let releaseGate = null;
  try { releaseGate = acquireGate(io, `${lockFile}.gate`); } catch { releaseGate = null; }
  try {
    releaseHeld(io, lockFile, token);
    restoreLiveQuarantine(io, lockFile, token);
  } finally {
    if (releaseGate) {
      try { releaseGate(); } catch { /* the lock release already ran */ }
    }
  }
}

function acquireIntakeLock(io, file) {
  if (!io || typeof io.openSync !== 'function' || typeof file !== 'string' || file === '') throw refuseBooked();
  const lockFile = `${file}.lock`;
  const issued = ourLockBody();
  const release = () => dropOurLock(io, lockFile, issued.token);
  if (publishLock(io, lockFile, issued.body)) return release;
  const held = readHolder(io, lockFile);
  const stale = !!(held && holderIsStale(held, lockMtime(io, lockFile)));
  if (stale !== true) throw refuseBooked();
  const releaseGate = acquireGate(io, `${lockFile}.gate`);
  if (!releaseGate) throw refuseBooked();
  try {
    const again = readHolder(io, lockFile);
    if (!again || !sameParsed(held, again) || !holderIsStale(again, lockMtime(io, lockFile))) {
      throw refuseBooked();
    }
    if (!claimStale(io, lockFile)) throw refuseBooked();
    if (publishLock(io, lockFile, issued.body, releaseGate.token)) return release;
    throw refuseBooked();
  } finally {
    releaseGate();
  }
}

function atomicWrite(io, dir, file, text) {
  io.mkdirSync(dir, { recursive: true });
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  let tmp = '';
  let fd = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      fd = io.openSync(tmp, flags, 0o600);
      break;
    } catch (err) {
      fd = null;
      if (!err || err.code !== 'EEXIST' || attempt === 7) throw err;
    }
  }
  try {
    if (typeof io.fchmodSync === 'function') io.fchmodSync(fd, 0o600);
    const buf = Buffer.from(text);
    let offset = 0;
    while (offset < buf.length) {
      const n = io.writeSync(fd, buf, offset, buf.length - offset);
      if (!Number.isInteger(n) || n <= 0) throw new Error('short write');
      offset += n;
    }
    io.fsyncSync(fd);
  } catch (err) {
    try { io.closeSync(fd); } catch { /* already closed */ }
    try { if (typeof io.unlinkSync === 'function') io.unlinkSync(tmp); } catch { /* leftover is not reused */ }
    throw err;
  }
  io.closeSync(fd);
  try {
    io.renameSync(tmp, file);
  } catch (err) {
    try { if (typeof io.unlinkSync === 'function') io.unlinkSync(tmp); } catch { /* leftover is not reused */ }
    throw err;
  }
  const dfd = io.openSync(dir, 'r');
  try {
    io.fsyncSync(dfd);
  } finally {
    io.closeSync(dfd);
  }
}

/**
 * Hold the intake file lock, re-read the leaves, then run.
 * The lock is still held when run returns.
 */
export function withIntakeLock(dir, io, run) {
  if (typeof dir !== 'string' || dir === '') return { ok: false, reason: 'intake_unreadable' };
  const intake = { dir, file: path.join(dir, INTAKE_FILE), io: io || fs, leaves: [] };
  try {
    return locked(intake, 'throw', () => run(intake));
  } catch (err) {
    if (err && (err.code === 'intake_not_booked' || err.code === 'intake_unreadable')) {
      return { ok: false, reason: err.code, permanent: !!err.permanent };
    }
    throw err;
  }
}

function locked(intake, style, run) {
  let releaseLock;
  try {
    releaseLock = acquireIntakeLock(intake && intake.io, intake && intake.file);
  } catch (err) {
    if (style === 'throw') throw err;
    return { ok: false, reason: (err && err.code) || 'intake_not_booked', permanent: !!(err && err.permanent) };
  }
  const previous = intake.leaves;
  try {
    intake._intakeLockHeld = true;
    const fresh = openIntake(intake.dir, { io: intake.io });
    intake.leaves = fresh.leaves;
    indexPending(intake);
    return run();
  } catch (err) {
    intake.leaves = previous;
    indexPending(intake);
    if (style === 'throw') throw err;
    return { ok: false, reason: (err && err.code) || 'intake_not_booked', permanent: !!(err && err.permanent) };
  } finally {
    delete intake._intakeLockHeld;
    releaseLock();
  }
}

function emptyState() {
  return { v: 1, leaves: [] };
}

function readIntakeText(io, file) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (fs.constants.O_CLOEXEC || 0);
  if (typeof io.openSync !== 'function' || typeof io.fstatSync !== 'function' || typeof io.closeSync !== 'function') {
    return io.readFileSync(file, 'utf8');
  }
  const fd = io.openSync(file, flags);
  try {
    const st = io.fstatSync(fd);
    if (!st || typeof st.isFile !== 'function' || st.isFile() !== true) {
      const err = new Error('intake is not a regular file');
      err.code = 'ENOTREG';
      throw err;
    }
    return io.readFileSync(fd, 'utf8');
  } finally {
    io.closeSync(fd);
  }
}

function loadState(io, file) {
  if (!io.existsSync(file)) return emptyState();
  let parsed;
  try {
    parsed = JSON.parse(readIntakeText(io, file));
  } catch {
    return null;
  }
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.leaves)) return null;
  return parsed;
}

/**
 * @param {string} dir
 * @param {{ io?: object }} [opts]
 */
export function openIntake(dir, { io = fs } = {}) {
  if (typeof dir !== 'string' || dir === '') {
    const err = new Error('intake dir is missing');
    err.code = 'intake_unreadable';
    throw err;
  }
  const file = path.join(dir, INTAKE_FILE);
  const loaded = loadState(io, file);
  if (!loaded) {
    const err = new Error('intake is unreadable');
    err.code = 'intake_unreadable';
    throw err;
  }
  const intake = {
    dir,
    file,
    io,
    leaves: loaded.leaves,
  };
  indexPending(intake);
  return intake;
}

function indexPending(intake) {
  const map = new Map();
  if (intake && Array.isArray(intake.leaves)) {
    for (let i = 0; i < intake.leaves.length; i += 1) {
      const row = intake.leaves[i];
      if (row && typeof row.pendingId === 'string' && PENDING_ID.test(row.pendingId)) {
        map.set(row.pendingId, row);
      }
    }
  }
  intake.byPendingId = map;
}

function persist(intake) {
  const text = JSON.stringify({ v: 1, leaves: intake.leaves });
  atomicWrite(intake.io, intake.dir, intake.file, text);
  indexPending(intake);
}

export function tokenHashHex(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function pendingIdFor(paymentRef) {
  return createHash('sha256').update(String(paymentRef)).digest('hex').slice(0, 32);
}

function sameOwner(row, caller) {
  if (!row || !caller || typeof caller.bookId !== 'string' || typeof caller.token !== 'string') return false;
  if (row.bookId !== caller.bookId) return false;
  if (typeof row.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(row.tokenHash)) return false;
  const got = Buffer.from(tokenHashHex(caller.token), 'hex');
  const want = Buffer.from(row.tokenHash, 'hex');
  if (got.length !== want.length) return false;
  return timingSafeEqual(got, want);
}

function hashBound(row, bookId, tokenHash) {
  if (!row || typeof bookId !== 'string' || bookId === '') return false;
  if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)) return false;
  if (row.bookId !== bookId) return false;
  if (typeof row.tokenHash !== 'string' || row.tokenHash.length !== tokenHash.length) return false;
  return timingSafeEqual(Buffer.from(row.tokenHash, 'hex'), Buffer.from(tokenHash, 'hex'));
}

function lineHexOf(line) {
  if (line instanceof Uint8Array) return Buffer.from(line).toString('hex');
  if (typeof line === 'string') return line.toLowerCase();
  return '';
}

function findRef(intake, paymentRef) {
  for (let i = 0; i < intake.leaves.length; i += 1) {
    if (intake.leaves[i].paymentRef === paymentRef) return intake.leaves[i];
  }
  return null;
}

function leafRow(input, lineHex) {
  const hourStart = Number.isSafeInteger(input.hourStart) ? input.hourStart : null;
  const row = {
    paymentRef: input.paymentRef,
    pendingId: /^[0-9a-f]{32}$/.test(String(input.pendingId || ''))
      ? input.pendingId
      : randomBytes(16).toString('hex'),
    bookId: input.bookId,
    tokenHash: input.tokenHash,
    line: lineHex,
    hourStart,
    state: 'pending_anchor',
    finality: input.finality === 'final' ? 'final' : 'pending',
    receiptId: null,
    epoch: null,
  };
  if (typeof input.paymentHash === 'string' && /^[0-9a-f]{64}$/.test(input.paymentHash)) {
    row.paymentHash = input.paymentHash;
  }
  if (typeof input.txHash === 'string' && input.txHash) row.txHash = input.txHash;
  if (typeof input.rebookedFrom === 'string' && /^[0-9a-f]{64}$/.test(input.rebookedFrom)) {
    row.rebooked_from = input.rebookedFrom;
  }
  return row;
}

/** Missing finality is pending and is re-checked at seal. */
export function rowFinality(row) {
  if (row && row.finality === 'final') return 'final';
  return 'pending';
}

const PUBLIC_FINALITY_EXCLUDED = new Set(['reorged', 'refund_owed', 'not_settled', 'retired']);

/**
 * Finality shown on a public body. A sealed row is final unless the state
 * is excluded. The stored field is not rewritten.
 */
export function publicFinality(row) {
  if (!row || typeof row !== 'object') return 'pending';
  if (row.receiptId != null && !PUBLIC_FINALITY_EXCLUDED.has(row.state)) return 'final';
  if (row.finality === 'final') return 'final';
  return 'pending';
}

let houseDir = '';

export function setHouseIntakeDir(dir) {
  houseDir = typeof dir === 'string' ? dir : '';
}

export function houseIntakeDir() {
  return houseDir;
}

/**
 * Book one leaf. The same payment ref returns the same row.
 * A second line for that ref is refused. The owner is the first caller.
 * @param {object} intake
 * @param {object} input
 */
export function bookAwaiting(intake, input) {
  if (!intake || !Array.isArray(intake.leaves)) return { ok: false, reason: 'intake_unreadable' };
  if (intake._intakeLockHeld !== true) return locked(intake, 'return', () => bookAwaiting(intake, input));
  const paymentRef = typeof input?.paymentRef === 'string' ? input.paymentRef : '';
  if (!PAYMENT_REF.test(paymentRef)) return { ok: false, reason: 'bad_payment_ref' };
  const bookId = input?.caller?.bookId;
  const token = input?.caller?.token;
  if (typeof bookId !== 'string' || bookId === '' || typeof token !== 'string' || token === '') {
    return { ok: false, reason: 'bad_owner' };
  }
  const existing = findRef(intake, paymentRef);
  if (existing && existing.state === 'retired') return { ok: true, replay: true, row: existing };
  if (existing) return { ok: true, row: existing };
  const row = {
    paymentRef,
    pendingId: randomBytes(16).toString('hex'),
    bookId,
    tokenHash: tokenHashHex(token),
    line: null,
    hourStart: null,
    state: 'awaiting_block',
    finality: 'pending',
    receiptId: null,
    epoch: null,
    parkedAt: Math.floor(Date.now() / 1000),
  };
  if (typeof input.paymentHash === 'string' && /^[0-9a-f]{64}$/.test(input.paymentHash)) {
    row.paymentHash = input.paymentHash;
  }
  if (typeof input.txHash === 'string' && input.txHash) row.txHash = input.txHash;
  intake.leaves.push(row);
  if (input.deferPersist === true) return { ok: true, row };
  try {
    persist(intake);
  } catch (err) {
    intake.leaves.pop();
    indexPending(intake);
    if (intakeWriteIsPermanent(err)) {
      return { ok: false, reason: 'intake_unavailable', permanent: true };
    }
    return { ok: false, reason: 'intake_not_booked' };
  }
  return { ok: true, row };
}

export function bookLeaf(intake, input) {
  if (!intake || !Array.isArray(intake.leaves)) return { ok: false, reason: 'intake_unreadable' };
  if (intake._intakeLockHeld !== true) return locked(intake, 'throw', () => bookLeaf(intake, input));
  const paymentRef = typeof input?.paymentRef === 'string' ? input.paymentRef : '';
  if (!PAYMENT_REF.test(paymentRef)) return { ok: false, reason: 'bad_payment_ref' };
  const lineHex = lineHexOf(input?.line);
  if (!LINE_HEX.test(lineHex)) return { ok: false, reason: 'bad_line' };
  const bookId = input?.caller?.bookId;
  const token = input?.caller?.token;
  if (typeof bookId !== 'string' || bookId === '' || typeof token !== 'string' || token === '') {
    return { ok: false, reason: 'bad_owner' };
  }
  const tokenHash = tokenHashHex(token);
  const existing = findRef(intake, paymentRef);
  if (existing && existing.state === 'retired') return { ok: true, replay: true, row: existing };
  if (existing) {
    if (!sameOwner(existing, input.caller)) return { ok: false, reason: 'not_owner' };
    if (existing.state === 'awaiting_block' && existing.line == null) {
      const next = { ...existing, line: lineHex, state: 'pending_anchor', finality: 'pending' };
      if (Number.isSafeInteger(input.hourStart)) next.hourStart = input.hourStart;
      if (typeof input.txHash === 'string' && input.txHash) next.txHash = input.txHash;
      if (typeof input.paymentHash === 'string' && /^[0-9a-f]{64}$/.test(input.paymentHash)) {
        next.paymentHash = input.paymentHash;
      }
      const at = intake.leaves.indexOf(existing);
      intake.leaves[at] = next;
      if (input.deferPersist === true) return { ok: true, replay: false, row: next };
      try {
        persist(intake);
      } catch (err) {
        intake.leaves[at] = existing;
        const wrapped = new Error('intake not booked');
        wrapped.code = 'intake_not_booked';
        wrapped.cause = err;
        wrapped.permanent = intakeWriteIsPermanent(err);
        throw wrapped;
      }
      return { ok: true, replay: false, row: next };
    }
    if (existing.state === 'refund_owed') return { ok: true, replay: true, row: existing };
    if (existing.line !== lineHex) {
      if (existing.state === 'reorged' && existing.receiptId == null && typeof input.rebookedFrom === 'string') {
        const oldSha = createHash('sha256').update(Buffer.from(existing.line, 'hex')).digest('hex');
        if (input.rebookedFrom !== oldSha) return { ok: false, reason: 'intake_conflict' };
        existing.line = lineHex;
        existing.state = 'pending_anchor';
        existing.finality = 'pending';
        existing.rebooked_from = input.rebookedFrom;
        existing.receiptId = null;
        existing.epoch = null;
        delete existing.transferConfirmed;
        if (Number.isSafeInteger(input.hourStart)) existing.hourStart = input.hourStart;
        if (typeof input.txHash === 'string' && input.txHash) existing.txHash = input.txHash;
        if (input.deferPersist === true) return { ok: true, replay: false, rebooked: true, row: existing };
        try {
          persist(intake);
        } catch (err) {
          const wrapped = new Error('intake not booked');
          wrapped.code = 'intake_not_booked';
          wrapped.cause = err;
          wrapped.permanent = intakeWriteIsPermanent(err);
          throw wrapped;
        }
        return { ok: true, replay: false, rebooked: true, row: existing };
      }
      return { ok: false, reason: 'intake_conflict' };
    }
    return { ok: true, replay: true, row: existing };
  }
  const row = leafRow({
    paymentRef,
    bookId,
    tokenHash,
    hourStart: input.hourStart,
    paymentHash: input.paymentHash,
    txHash: input.txHash,
  }, lineHex);
  intake.leaves.push(row);
  if (input.deferPersist === true) return { ok: true, replay: false, row };
  try {
    persist(intake);
  } catch (err) {
    intake.leaves.pop();
    const wrapped = new Error('intake not booked');
    wrapped.code = 'intake_not_booked';
    wrapped.cause = err;
    wrapped.permanent = intakeWriteIsPermanent(err);
    throw wrapped;
  }
  return { ok: true, replay: false, row };
}

/**
 * Book many leaves under one lock and one intake rewrite.
 * @param {object} intake
 * @param {object[]} inputs
 */
export function bookHeldBatch(intake, inputs) {
  if (!intake || !Array.isArray(intake.leaves)) {
    const err = new Error('intake not booked');
    err.code = 'intake_not_booked';
    err.permanent = true;
    throw err;
  }
  if (intake._intakeLockHeld !== true) return locked(intake, 'throw', () => bookHeldBatch(intake, inputs));
  const out = [];
  let dirty = false;
  const list = Array.isArray(inputs) ? inputs : [];
  for (let i = 0; i < list.length; i += 1) {
    const spec = { ...list[i], deferPersist: true };
    const result = spec.awaiting === true ? bookAwaiting(intake, spec) : bookLeaf(intake, spec);
    if (result && result.ok === true && result.replay !== true) dirty = true;
    out.push(result);
  }
  if (dirty) persist(intake);
  return out;
}

/**
 * Rebook a leaf that is already owner-bound (the migrate path).
 * The raw token is not required. A live pending row is left as it is.
 */
export function bookBoundLeaf(intake, input) {
  if (!intake || !Array.isArray(intake.leaves)) return { ok: false, reason: 'intake_unreadable' };
  if (intake._intakeLockHeld !== true) return locked(intake, 'throw', () => bookBoundLeaf(intake, input));
  const paymentRef = typeof input?.paymentRef === 'string' ? input.paymentRef : '';
  if (!PAYMENT_REF.test(paymentRef)) return { ok: false, reason: 'bad_payment_ref' };
  const lineHex = lineHexOf(input?.line);
  if (!LINE_HEX.test(lineHex)) return { ok: false, reason: 'bad_line' };
  const bookId = input?.bookId;
  const tokenHash = typeof input?.tokenHash === 'string' ? input.tokenHash.toLowerCase() : '';
  if (typeof bookId !== 'string' || bookId === '' || !/^[0-9a-f]{64}$/.test(tokenHash)) {
    return { ok: false, reason: 'bad_owner' };
  }
  const existing = findRef(intake, paymentRef);
  if (existing) {
    if (!hashBound(existing, bookId, tokenHash)) return { ok: false, reason: 'not_owner' };
    if (existing.line !== lineHex) return { ok: false, reason: 'intake_conflict' };
    return { ok: true, replay: true, row: existing };
  }
  const row = leafRow({
    paymentRef,
    bookId,
    tokenHash,
    hourStart: input.hourStart,
  }, lineHex);
  intake.leaves.push(row);
  try {
    persist(intake);
  } catch (err) {
    intake.leaves.pop();
    const wrapped = new Error('intake not booked');
    wrapped.code = 'intake_not_booked';
    wrapped.cause = err;
    wrapped.permanent = intakeWriteIsPermanent(err);
    throw wrapped;
  }
  return { ok: true, replay: false, row };
}

/**
 * Terminal hold after a paid book failed. Does not replace a booked leaf.
 */
export function writeRefund(intake, input) {
  if (!intake || !Array.isArray(intake.leaves)) return { ok: false, reason: 'intake_unreadable' };
  if (intake._intakeLockHeld !== true) return locked(intake, 'throw', () => writeRefund(intake, input));
  const paymentRef = typeof input?.paymentRef === 'string' ? input.paymentRef : '';
  if (!PAYMENT_REF.test(paymentRef)) return { ok: false, reason: 'bad_payment_ref' };
  const bookId = input?.caller?.bookId;
  const token = input?.caller?.token;
  if (typeof bookId !== 'string' || bookId === '' || typeof token !== 'string' || token === '') {
    return { ok: false, reason: 'bad_owner' };
  }
  const existing = findRef(intake, paymentRef);
  if (existing) {
    if (!sameOwner(existing, input.caller)) return { ok: false, reason: 'not_owner' };
    return { ok: true, replay: true, row: existing };
  }
  const row = {
    paymentRef,
    pendingId: /^[0-9a-f]{32}$/.test(String(input.pendingId || ''))
      ? input.pendingId
      : randomBytes(16).toString('hex'),
    bookId,
    tokenHash: tokenHashHex(token),
    line: null,
    hourStart: Number.isSafeInteger(input.hourStart) ? input.hourStart : null,
    state: 'refund_owed',
    receiptId: null,
    epoch: null,
  };
  if (typeof input.paymentHash === 'string' && /^[0-9a-f]{64}$/.test(input.paymentHash)) {
    row.paymentHash = input.paymentHash;
  }
  intake.leaves.push(row);
  try {
    persist(intake);
  } catch (err) {
    intake.leaves.pop();
    const wrapped = new Error('intake not booked');
    wrapped.code = 'intake_not_booked';
    wrapped.cause = err;
    wrapped.permanent = intakeWriteIsPermanent(err);
    throw wrapped;
  }
  return { ok: true, replay: false, row };
}

export function readIntakeLeaves(dir, io = fs) {
  if (typeof dir !== 'string' || dir === '') return { ok: true, leaves: [] };
  let intake;
  try {
    intake = openIntake(dir, { io });
  } catch (err) {
    return { ok: false, reason: err?.code || 'intake_unreadable' };
  }
  return { ok: true, leaves: intake.leaves };
}

export function updateLeaf(dir, paymentRef, mutate, io = fs) {
  if (typeof dir !== 'string' || dir === '') return { ok: false, reason: 'intake_unreadable' };
  const intake = { dir, file: path.join(dir, INTAKE_FILE), io, leaves: [] };
  return locked(intake, 'return', () => {
    const row = findRef(intake, paymentRef);
    if (!row) return { ok: false, reason: 'intake_unreadable' };
    const before = JSON.stringify(row);
    mutate(row);
    if (JSON.stringify(row) === before) return { ok: true, row };
    try {
      persist(intake);
    } catch (err) {
      return { ok: false, reason: err?.code || 'intake_not_booked' };
    }
    return { ok: true, row };
  });
}

const SERVED_DIGEST = /^[0-9a-f]{64}$/;

function lineContentDigest(lineHex) {
  if (typeof lineHex !== 'string' || !LINE_HEX.test(lineHex)) return null;
  const accepted = acceptCoreLine(Uint8Array.from(Buffer.from(lineHex, 'hex')));
  if (!accepted || accepted.ok !== true || !accepted.content || !accepted.content.contentDigest) return null;
  return Buffer.from(accepted.content.contentDigest).toString('hex');
}

/**
 * Optional served fields on a new pending_anchor booking. A later call does
 * not overwrite digest or served_at. A retired row, a refund_owed row, a
 * rebooked row, and a line whose content digest differs are left unchanged.
 */
export function noteServedFields(dir, paymentRef, fields) {
  if (!fields || typeof fields !== 'object') return { ok: false, reason: 'served_not_built' };
  return updateLeaf(dir, paymentRef, (row) => {
    if (!row || typeof row.digest === 'string') return;
    if (row.state !== 'pending_anchor') return;
    if (typeof row.rebooked_from === 'string') return;
    if (typeof fields.digest !== 'string' || !SERVED_DIGEST.test(fields.digest)) return;
    const lineDigest = lineContentDigest(row.line);
    if (typeof lineDigest !== 'string' || lineDigest.toLowerCase() !== fields.digest.toLowerCase()) return;
    if (!Number.isSafeInteger(fields.served_at) || fields.served_at < 0) return;
    if (typeof fields.route !== 'string' || fields.route.length === 0 || fields.route.length > 300) return;
    if (fields.form !== 'chit402-served-body-v1') return;
    row.form = fields.form;
    row.digest = fields.digest;
    row.served_at = fields.served_at;
    row.route = fields.route;
  });
}

export function findLeafByPendingId(dir, pendingId, io = fs) {
  if (typeof pendingId !== 'string' || !PENDING_ID.test(pendingId)) return null;
  let intake;
  try {
    intake = openIntake(dir, { io });
  } catch {
    return null;
  }
  if (!intake.byPendingId) indexPending(intake);
  return intake.byPendingId.get(pendingId) || null;
}

export function findByPaymentRef(intake, paymentRef) {
  if (!intake || !Array.isArray(intake.leaves)) return null;
  return findRef(intake, paymentRef);
}

/**
 * Leaves still waiting for a sealer epoch. A missing file is empty.
 * A corrupt file is refused.
 */
export function readPendingLines(dir, io = fs) {
  if (typeof dir !== 'string' || dir === '') return { ok: true, lines: [] };
  let intake;
  try {
    intake = openIntake(dir, { io });
  } catch (err) {
    return { ok: false, reason: err?.code || 'intake_unreadable' };
  }
  const lines = [];
  for (let i = 0; i < intake.leaves.length; i += 1) {
    const row = intake.leaves[i];
    if (!row || row.state !== 'pending_anchor' || row.receiptId != null) continue;
    if (typeof row.line !== 'string' || !LINE_HEX.test(row.line)) {
      return { ok: false, reason: 'intake_unreadable' };
    }
    if (typeof row.bookId !== 'string' || row.bookId === '') return { ok: false, reason: 'intake_unreadable' };
    if (!PAYMENT_REF.test(row.paymentRef || '')) return { ok: false, reason: 'intake_unreadable' };
    const line = {
      line: Uint8Array.from(Buffer.from(row.line, 'hex')),
      bookId: row.bookId,
      paymentRef: row.paymentRef,
    };
    if (row.finality === 'final' || row.finality === 'pending') line.finality = row.finality;
    if (Number.isSafeInteger(row.hourStart) && row.hourStart >= 0) line.hourStart = row.hourStart;
    lines.push(line);
  }
  return { ok: true, lines };
}

/** Commit-time gate. A refund_owed row is not sealed. */
export function commitStateIsPendingAnchor(row) {
  return !!(row && row.state === 'pending_anchor');
}

/**
 * Mark one booked row before a statement is signed. A second call does not
 * clear a statement that is already stored.
 */
export function reservePendingStatement(dir, paymentRef) {
  let reason = 'statement_refused';
  const wrote = updateLeaf(dir, paymentRef, (row) => {
    if (!row) {
      reason = 'statement_refused';
      return;
    }
    if (typeof row.pendingStatement === 'string' && row.pendingStatement.length > 0) {
      reason = 'statement_exists';
      return;
    }
    if (row.statementReserved === true) {
      reason = 'statement_reserved';
      return;
    }
    if (row.state !== 'pending_anchor' || row.receiptId != null) {
      reason = 'statement_refused';
      return;
    }
    if (typeof row.line !== 'string' || !/^[0-9a-f]+$/.test(row.line)) {
      reason = 'statement_refused';
      return;
    }
    row.statementReserved = true;
    reason = 'reserved';
  });
  if (!wrote || wrote.ok !== true) return { ok: false, reason: wrote?.reason || 'intake_unavailable' };
  return { ok: reason === 'reserved' || reason === 'statement_exists', reason, row: wrote.row };
}

let failStatementStore = false;

/** Test-only. The next store returns unavailable and does not write bytes. */
export function failNextStatementStoreForTests() {
  if (process.env.NODE_ENV !== 'test') return;
  failStatementStore = true;
}

/** Persist the exact envelope bytes. Refuses a second statement. */
export function storePendingStatement(dir, paymentRef, bytes) {
  if (failStatementStore) {
    failStatementStore = false;
    return { ok: false, reason: 'intake_unavailable' };
  }
  if (typeof bytes !== 'string' || bytes.length === 0 || bytes.length > 8192) {
    return { ok: false, reason: 'statement_refused' };
  }
  let reason = 'statement_refused';
  const wrote = updateLeaf(dir, paymentRef, (row) => {
    if (!row || row.statementReserved !== true) {
      reason = 'statement_refused';
      return;
    }
    if (typeof row.pendingStatement === 'string' && row.pendingStatement.length > 0) {
      reason = 'statement_exists';
      return;
    }
    if (row.state !== 'pending_anchor' || row.receiptId != null) {
      reason = 'statement_refused';
      return;
    }
    row.pendingStatement = bytes;
    reason = 'stored';
  });
  if (!wrote || wrote.ok !== true) return { ok: false, reason: wrote?.reason || 'intake_unavailable' };
  return { ok: reason === 'stored', reason, row: wrote.row };
}

/**
 * The sealer included these leaves. They are not booked again.
 */
export function sealIntakeLines(dir, pairs, io = fs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return { ok: true, sealed: 0 };
  if (typeof dir !== 'string' || dir === '') return { ok: false, reason: 'intake_unreadable' };
  const intake = { dir, file: path.join(dir, INTAKE_FILE), io, leaves: [] };
  return locked(intake, 'return', () => sealIntakeBody(intake, pairs));
}

function sealIntakeBody(intake, pairs) {
  for (let i = 0; i < pairs.length; i += 1) {
    const asked = pairs[i];
    const owed = findRef(intake, asked && asked.paymentRef);
    if (owed && owed.state === 'refund_owed') return { ok: false, reason: 'refund_owed', sealed: 0 };
  }
  let sealed = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    const pair = pairs[i];
    const row = findRef(intake, pair.paymentRef);
    if (!commitStateIsPendingAnchor(row)) continue;
    if (row.receiptId != null && row.receiptId !== pair.receiptId) {
      return { ok: false, reason: 'intake_conflict' };
    }
    row.receiptId = pair.receiptId;
    row.epoch = pair.epoch;
    sealed += 1;
  }
  if (sealed === 0) return { ok: true, sealed: 0 };
  try {
    persist(intake);
  } catch {
    return { ok: false, reason: 'intake_not_booked' };
  }
  return { ok: true, sealed };
}

/**
 * Owner read by public id. A different caller gets null, the same as a miss.
 */
export function readOwnedPending(dir, pendingId, caller, io = fs) {
  if (typeof dir !== 'string' || dir === '') return null;
  if (typeof pendingId !== 'string' || !PENDING_ID.test(pendingId)) return null;
  let intake;
  try {
    intake = openIntake(dir, { io });
  } catch {
    return null;
  }
  for (let i = 0; i < intake.leaves.length; i += 1) {
    const row = intake.leaves[i];
    if (row.pendingId !== pendingId) continue;
    if (!sameOwner(row, caller)) return null;
    return row;
  }
  return null;
}
