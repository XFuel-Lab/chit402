/**
 * Shared by-tx lookup. The receipt route and the retire pass both use it.
 * A test may inject the lookup. Production uses the listener and the ledger.
 */

let injected = null;
let findTask = null;
let findLedger = null;

/** Lowercase an EVM id and keep `0x`. Any other id, including base58, is unchanged. */
export function txLookupKey(tx) {
  const raw = String(tx ?? '').trim();
  if (!raw) return '';
  const colon = raw.indexOf(':');
  const prefix = colon > 0 ? raw.slice(0, colon + 1) : '';
  const id = colon > 0 ? raw.slice(colon + 1).trim() : raw;
  if (/^0x[0-9a-fA-F]+$/i.test(id)) return `${prefix}0x${id.slice(2).toLowerCase()}`;
  if (/^[0-9a-fA-F]{64}$/.test(id)) return `${prefix}0x${id.toLowerCase()}`;
  return raw;
}

export function setLegacyLookup(fn) {
  injected = typeof fn === 'function' ? fn : null;
}

/** Production finders. createApp binds these. A missing pair is not a lookup. */
export function bindLegacyFinders(finders = {}) {
  findTask = typeof finders.findTask === 'function' ? finders.findTask : null;
  findLedger = typeof finders.findLedger === 'function' ? finders.findLedger : null;
}

export function legacyLookupBound() {
  return typeof findTask === 'function' || typeof findLedger === 'function';
}

function unresolvedLookup() {
  const err = new Error('intake_track_unresolved');
  err.code = 'intake_track_unresolved';
  throw err;
}

export function lookupLegacyPayment(tx, opts = {}) {
  const key = txLookupKey(tx);
  if (typeof injected === 'function') return injected(key, opts);
  if (!findTask && !findLedger) unresolvedLookup();
  let task = null;
  if (findTask) task = findTask(key, opts);
  const ledgerRow = task || !findLedger ? null : findLedger(key, opts);
  return { task, ledgerRow };
}

export function legacyForPayment(tx, deps = {}) {
  const key = txLookupKey(tx);
  if (injected) return injected(key, deps);
  if (typeof deps.lookup === 'function') return deps.lookup(key, deps);
  if (findTask || findLedger) return lookupLegacyPayment(tx, deps);
  unresolvedLookup();
}

export const TRACK_ORPHAN_JSON = '{"code":"track_orphan","state":"track_orphan"}';
export const TRACK_ORPHAN_HTML = '<!doctype html><title>Chit402</title><p>This receipt is not ready.</p>';

function requestReceiptPath(task) {
  return `/receipt/${encodeURIComponent(String(task && task.taskId ? task.taskId : ''))}`;
}

function locationPath(target) {
  if (typeof target !== 'string' || target === '') return '';
  try {
    return new URL(target).pathname;
  } catch {
    const query = target.indexOf('?');
    return query === -1 ? target : target.slice(0, query);
  }
}

export function v13ReceiptTarget(task, baseUrl) {
  if (!task || !task.meta || task.meta.receiptTrack !== 'v13') return null;
  const root = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
  const pending = typeof task.meta.pendingId === 'string' && /^[0-9a-f]{32}$/.test(task.meta.pendingId)
    ? task.meta.pendingId
    : '';
  const stored = typeof task.meta.v13VerifyUrl === 'string' ? task.meta.v13VerifyUrl : '';
  const target = stored || (pending ? `${root}/receipt/${pending}` : '');
  if (!target) return null;
  if (locationPath(target) === requestReceiptPath(task)) return null;
  return target;
}

/** v13-marked tasks redirect and never lazy-sign. Everyone else keeps the legacy GET. */
export function receiptGetAction(task, baseUrl) {
  if (task && task.meta && task.meta.receiptTrack === 'v13') {
    const target = v13ReceiptTarget(task, baseUrl);
    if (!target || locationPath(target) === requestReceiptPath(task)) return { kind: 'orphan' };
    return { kind: 'redirect', location: target, persistSignature: false };
  }
  return { kind: 'legacy', persistSignature: true };
}

export function byTxLocation(task, ledgerRow, baseUrl, fmt) {
  const taskId = (task && task.taskId) || (ledgerRow && ledgerRow.task_id) || null;
  if (!taskId) return null;
  if (task && task.meta && task.meta.receiptTrack === 'v13') {
    return v13ReceiptTarget(task, baseUrl);
  }
  return `${baseUrl}/receipt/${encodeURIComponent(taskId)}${fmt ? `?format=${fmt}` : ''}`;
}

export function legacyVerifyUrl(tx) {
  if (!tx) return null;
  let found;
  try {
    found = legacyForPayment(tx);
  } catch {
    return null;
  }
  const id = found && (found.task?.taskId || found.ledgerRow?.task_id);
  if (!id) return null;
  return `/receipt/${encodeURIComponent(String(id))}`;
}

export function taskHasLegacyJws(task) {
  const sig = task && (task.issuerSignature || task.issuer_signature);
  return !!(sig && typeof sig === 'object' && typeof sig.jws === 'string' && sig.jws);
}

export function trackOf(task, ledgerRow) {
  if (task && task.meta && task.meta.receiptTrack === 'v13') return 'v13';
  if (ledgerRow && ledgerRow.receipt_track === 'v13') return 'v13';
  return '';
}
