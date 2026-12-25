/**
 * Gateway receipt / task ids.
 *
 * New ids are minted as `chit-<uuid>`. Rows already stored as `xfuel-<uuid>`
 * keep that spelling. `chit-<uuid>` and `xfuel-<uuid>` name the same receipt
 * for lookup, so a public `/receipt/chit-…` URL still finds a legacy row and
 * a newly minted `chit-…` row is found by the id that was stored.
 */

import crypto from 'crypto';

export const RECEIPT_TASK_ID_PREFIX = 'chit-';

/** Mint a new gateway receipt / task id. */
export function mintReceiptTaskId() {
  return `${RECEIPT_TASK_ID_PREFIX}${crypto.randomUUID()}`;
}

/**
 * The other public spelling of a chit-/xfuel- id, or null when the id has
 * neither prefix.
 * @param {unknown} taskId
 * @returns {string|null}
 */
export function aliasReceiptTaskId(taskId) {
  if (typeof taskId !== 'string' || taskId === '') return null;
  if (taskId.startsWith('chit-')) return `xfuel-${taskId.slice(5)}`;
  if (taskId.startsWith('xfuel-')) return `chit-${taskId.slice(6)}`;
  return null;
}

/**
 * Lookup keys for a receipt id: the requested spelling first, then the alias.
 * @param {unknown} taskId
 * @returns {string[]}
 */
export function receiptTaskIdLookupKeys(taskId) {
  if (taskId == null || taskId === '') return [];
  const id = String(taskId);
  const keys = [id];
  const alias = aliasReceiptTaskId(id);
  if (alias && alias !== id) keys.push(alias);
  return keys;
}

/**
 * Read a Map-like store by receipt id, trying the alias when the exact key misses.
 * @param {{ get?: Function, has?: Function }|null|undefined} map
 * @param {unknown} taskId
 * @returns {unknown}
 */
export function mapGetByTaskId(map, taskId) {
  if (!map || typeof map.get !== 'function') return undefined;
  for (const key of receiptTaskIdLookupKeys(taskId)) {
    if (typeof map.has === 'function' ? map.has(key) : map.get(key) != null) {
      const value = map.get(key);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

/**
 * @param {{ has?: Function, get?: Function }|null|undefined} map
 * @param {unknown} taskId
 * @returns {boolean}
 */
export function mapHasByTaskId(map, taskId) {
  if (!map) return false;
  for (const key of receiptTaskIdLookupKeys(taskId)) {
    if (typeof map.has === 'function' && map.has(key)) return true;
    if (typeof map.get === 'function' && map.get(key) != null) return true;
  }
  return false;
}

/**
 * The stored spelling of a receipt id, or null when neither spelling is present.
 * Inclusion proofs name the leaf that was written, so a `chit-` lookup of a
 * legacy `xfuel-` row still reports the stored id.
 * @param {{ has?: Function, get?: Function }|null|undefined} map
 * @param {unknown} taskId
 * @returns {string|null}
 */
export function mapStoredTaskId(map, taskId) {
  if (!map) return null;
  for (const key of receiptTaskIdLookupKeys(taskId)) {
    if (typeof map.has === 'function' && map.has(key)) return key;
    if (typeof map.get === 'function' && map.get(key) != null) return key;
  }
  return null;
}
