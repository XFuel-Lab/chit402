/**
 * Single writer for closeHour.
 *
 * One close is in flight. A second call is sealer_busy and does not Sign
 * or send. The whole attempt is bounded by CHIT_SEALER_CLOSE_TIMEOUT_MS
 * (default 20000, clamped 1000–30000). A timeout or an unexpected throw
 * is sealer_unavailable. The journal line carries one sub-reason.
 *
 * After a timeout the generation moves, so a late Sign cannot send, and
 * the slot is released so the next tick can recover. A per-call abort
 * fires with the timeout. This module does not install an interval and
 * is not called from startServer.
 */

import { closeHour } from './close.js';
import { clampBoundedTimeout } from './kms-secp256k1.js';

const SEALER_CLOSE_TIMEOUT_DEFAULT_MS = 20000;

/** Set on a guard result after that attempt has already logged. */
export const sealerGuardLogged = Symbol('sealerGuardLogged');

const GUARD_TIMER = { guardTimer: true };

export const CLOSE_REASONS = Object.freeze([
  'backlog_too_large',
  'bad_epoch',
  'bad_line',
  'bad_random',
  'bad_type',
  'duplicate_payment',
  'epoch_house_conflict',
  'epoch_not_next',
  'intake_conflict',
  'intake_not_booked',
  'size_cap',
  'store_conflict',
  'tier_exceeded',
  'unknown_book',
  'unknown_wallet',
]);

const CLOSE_REASON_SET = new Set(CLOSE_REASONS);

const SUB_REASONS = new Set([
  'kms_sign_denied',
  'kms_timeout',
  'sign_invalid',
  'store_throw',
  'close_timeout',
  'close_refused',
  'other',
]);

const DENIED_NAMES = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'IncompleteSignatureException',
  'ExpiredTokenException',
  'CredentialsProviderError',
]);

const SIGN_INVALID = new Set([
  'checkpoint_sign_invalid',
  'checkpoint_address_mismatch',
  'y_parity_unmatched',
]);

const STORE_CODES = new Set([
  'store_unreadable',
  'bad_book',
  'intent_log_short',
  'intent_log_torn',
  'intent_log_refused',
]);

const FS_CODE = /^E[A-Z0-9]+$/;

let refusalLog = null;

/** Test sink. Unset uses the gateway logger. */
export function setSealerRefusalLog(fn) {
  refusalLog = typeof fn === 'function' ? fn : null;
}

function defaultCloseLog(fields, msg) {
  import('../gateway/src/logger.js').then((mod) => {
    try { mod.default.error(fields, msg); } catch { /* the refusal is already returned */ }
  }, () => {});
}

function finishReason(reason, closeReason) {
  const locked = SUB_REASONS.has(reason) ? reason : 'other';
  if (locked !== 'close_refused') return { code: 'sealer_unavailable', reason: locked };
  if (!CLOSE_REASON_SET.has(closeReason)) return { code: 'sealer_unavailable', reason: 'other' };
  return { code: 'sealer_unavailable', reason: 'close_refused', closeReason };
}

function isFsError(err) {
  return !!(err && typeof err.syscall === 'string' && typeof err.code === 'string' && FS_CODE.test(err.code));
}

function isReturned(input) {
  return !!(
    input
    && typeof input === 'object'
    && !(input instanceof Error)
    && input.guardTimer !== true
    && input.ok === false
    && typeof input.reason === 'string'
  );
}

/**
 * One classification for a thrown error or a returned `{ ok:false, reason }`.
 * `knownCodes` is the scheduler REASONS set. A name in that set, other than
 * `sealer_unavailable`, is logged as `{ code }` with no sub-reason.
 * @param {unknown} input
 * @param {Set<string>} [knownCodes]
 */
export function classifyCloseFailure(input, knownCodes) {
  if (input && typeof input === 'object' && input.guardTimer === true) {
    return finishReason('close_timeout');
  }
  if (isReturned(input)) {
    const reason = input.reason;
    if (
      reason !== 'sealer_unavailable'
      && knownCodes
      && typeof knownCodes.has === 'function'
      && knownCodes.has(reason)
    ) {
      return { code: reason };
    }
    if (CLOSE_REASON_SET.has(reason)) return finishReason('close_refused', reason);
    return finishReason(reason);
  }
  const name = input && typeof input === 'object' && typeof input.name === 'string' ? input.name : '';
  const kmsKind = input && typeof input === 'object' && typeof input.kmsKind === 'string' ? input.kmsKind : '';
  const code = input && typeof input === 'object' && typeof input.code === 'string' ? input.code : '';
  if (kmsKind === 'timeout' || name === 'TimeoutError' || name === 'AbortError') return finishReason('kms_timeout');
  if (kmsKind === 'denied' || DENIED_NAMES.has(name)) return finishReason('kms_sign_denied');
  if (SIGN_INVALID.has(code)) return finishReason('sign_invalid');
  if (STORE_CODES.has(code) || isFsError(input)) return finishReason('store_throw');
  return finishReason('other');
}

function refusalLine(input, knownCodes) {
  const fields = classifyCloseFailure(input, knownCodes);
  if (fields.code !== 'sealer_unavailable') return { code: fields.code };
  const line = { code: 'sealer_unavailable', reason: fields.reason };
  if (fields.reason === 'close_refused' && typeof fields.closeReason === 'string') {
    line.closeReason = fields.closeReason;
  }
  return line;
}

function logCloseRefusal(log, input, knownCodes) {
  const fields = refusalLine(input, knownCodes);
  const msg = 'sealer close refused';
  const sink = typeof log === 'function' ? log : (refusalLog || defaultCloseLog);
  try { sink(fields, msg); } catch { /* the caller still gets the named code */ }
}

function sealerRefused() {
  const err = new Error('sealer unavailable');
  err.code = 'sealer_unavailable';
  return err;
}

function markedUnavailable() {
  return { ok: false, reason: 'sealer_unavailable', [sealerGuardLogged]: true };
}

/** `CHIT_SEALER_CLOSE_TIMEOUT_MS`. Default 20000. Same clamp as checkpoint KMS. */
export function sealerCloseTimeoutMs(env) {
  const raw = env == null ? undefined : env.CHIT_SEALER_CLOSE_TIMEOUT_MS;
  return clampBoundedTimeout(raw, SEALER_CLOSE_TIMEOUT_DEFAULT_MS);
}

const slot = { busy: false, generation: 0 };

/** Drops the in-flight bit. A late send still sees the moved generation. */
export function resetSealerGuardForTest() {
  slot.generation += 1;
  slot.busy = false;
}

const GUARD_REASONS = new Set([
  'anchor_simulation_failed',
  'anchor_head_mismatch',
  'anchor_reverted',
  'anchor_quorum',
]);

/**
 * One in-flight sealer attempt. close, recover, and fee replacement share
 * this slot. A timeout aborts the call and moves the generation, then
 * releases the slot.
 * @param {(ctx: { signal: AbortSignal, stale: () => boolean }) => Promise<object>} fn
 * @param {{ env?: object, log?: Function, knownCodes?: Set<string> }} [deps]
 */
export async function withSealerGuard(fn, deps = {}) {
  if (slot.busy) return { ok: false, reason: 'sealer_busy' };
  slot.busy = true;
  const generation = slot.generation;
  const env = deps && Object.prototype.hasOwnProperty.call(deps, 'env') ? deps.env : process.env;
  const log = deps && deps.log;
  const knownCodes = deps && deps.knownCodes;
  const ms = sealerCloseTimeoutMs(env);
  const ac = new AbortController();
  let timedOut = false;
  let logged = false;
  let timer;

  function stale() {
    return timedOut || slot.generation !== generation || ac.signal.aborted;
  }

  function logOnce(input) {
    if (logged) return;
    logged = true;
    logCloseRefusal(log, input, knownCodes);
  }

  const work = Promise.resolve().then(() => fn({ signal: ac.signal, stale }));
  const guarded = work.then(
    (value) => {
      if (!stale()) return value;
      logOnce(GUARD_TIMER);
      return markedUnavailable();
    },
    (err) => {
      if (stale()) {
        logOnce(GUARD_TIMER);
        return markedUnavailable();
      }
      const code = err && err.code;
      if (typeof code === 'string' && GUARD_REASONS.has(code)) return { ok: false, reason: code };
      const fields = classifyCloseFailure(err, knownCodes);
      if (fields.code !== 'sealer_unavailable') return { ok: false, reason: fields.code };
      logOnce(err);
      return markedUnavailable();
    },
  );

  try {
    return await Promise.race([
      guarded,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          slot.generation += 1;
          ac.abort();
          logOnce(GUARD_TIMER);
          resolve(markedUnavailable());
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    slot.busy = false;
  }
}

/**
 * The production close entry. closeHour is called from here only.
 * @param {object} sealer
 * @param {object} input
 * @param {{ env?: object, log?: Function, knownCodes?: Set<string> }} [deps]
 */
export async function guardCloseHour(sealer, input, deps = {}) {
  return withSealerGuard(({ signal, stale }) => {
    const body = input || {};
    async function guardedSend(wire) {
      if (stale()) throw sealerRefused();
      const tx = await body.send(wire, { signal });
      if (stale()) throw sealerRefused();
      return tx;
    }
    const next = typeof body.send === 'function'
      ? { ...body, send: guardedSend, signal }
      : body;
    return closeHour(sealer, next);
  }, deps);
}
