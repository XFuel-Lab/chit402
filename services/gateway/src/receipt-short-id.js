/**
 * Short public receipt ids such as `chit-77976d36`.
 * A full UUID id is never treated as a short prefix.
 */

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_RE = /^(chit|xfuel)-([0-9a-f]{8,})$/i;

/** Hex of a full chit-/xfuel- UUID id, or null. */
export function receiptUuidHex(taskId) {
  if (typeof taskId !== 'string' || taskId === '') return null;
  const match = taskId.match(/^(?:chit|xfuel)-(.+)$/i);
  if (!match || !FULL_UUID_RE.test(match[1])) return null;
  return match[1].replace(/-/g, '').toLowerCase();
}

/**
 * Hex prefix of a short receipt id, or null when the id is not a short form.
 * Full UUID ids return null so exact lookup stays in charge.
 */
export function shortReceiptHexPrefix(rawId) {
  if (typeof rawId !== 'string') return null;
  const match = rawId.trim().match(SHORT_RE);
  if (!match) return null;
  if (FULL_UUID_RE.test(match[2])) return null;
  const hex = match[2].replace(/-/g, '').toLowerCase();
  return hex.length >= 8 ? hex : null;
}

/**
 * Unique full receipt id whose UUID hex starts with `prefixHex`.
 * `chit-` and `xfuel-` spellings of the same UUID count as one receipt.
 *
 * @param {string|null} prefixHex
 * @param {Iterable<unknown>} ids
 * @returns {{ kind: 'one', id: string } | { kind: 'many' } | { kind: 'none' }}
 */
export function uniqueReceiptIdForPrefix(prefixHex, ids) {
  if (!prefixHex || typeof prefixHex !== 'string') return { kind: 'none' };
  const hits = new Map();
  for (const raw of ids || []) {
    if (typeof raw !== 'string' || raw === '' || raw === 'genesis') continue;
    const hex = receiptUuidHex(raw);
    if (!hex || !hex.startsWith(prefixHex)) continue;
    if (!hits.has(hex)) hits.set(hex, raw);
  }
  if (hits.size === 1) return { kind: 'one', id: [...hits.values()][0] };
  if (hits.size > 1) return { kind: 'many' };
  return { kind: 'none' };
}
