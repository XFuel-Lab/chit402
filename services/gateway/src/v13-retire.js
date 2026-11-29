/**
 * Retire intake rows whose payment already has a legacy receipt.
 * Rows are marked, never deleted. A v13 marker is never retired.
 */

import { readIntakeLeaves, updateLeaf } from '../../chit-store/intake.js';
import { withLock } from './v13-issue.js';
import { taskHasLegacyJws, trackOf } from './legacy-for-payment.js';

const OPEN = new Set(['pending_anchor', 'awaiting_block', 'reorged']);

export function legacyReason(found) {
  if (!found || found.unresolved === true) return 'unresolved';
  const task = found.task || null;
  const ledger = found.ledgerRow || found.ledger || null;
  if (!task && !ledger) return 'unresolved';
  if (trackOf(task, ledger) === 'v13' && !taskHasLegacyJws(task)) return '';
  if (taskHasLegacyJws(task)) return 'legacy_receipt_exists';
  if (trackOf(task, ledger) !== 'v13') return 'legacy_track';
  return '';
}

/**
 * @param {{ dir: string, io?: object, lookup?: Function, log?: Function }} input
 */
export async function retireLegacyRows(input = {}) {
  const dir = input.dir;
  const io = input.io;
  const lookup = input.lookup;
  const log = input.log;
  let retired = 0;
  let unresolved = 0;
  const loaded = readIntakeLeaves(dir, io);
  const leaves = loaded.ok && Array.isArray(loaded.leaves) ? loaded.leaves : [];
  for (let i = 0; i < leaves.length; i += 1) {
    const row = leaves[i];
    if (!row || row.state === 'retired' || row.receiptId != null || !OPEN.has(row.state)) continue;
    if (!row.txHash || typeof lookup !== 'function') {
      unresolved += 1;
      continue;
    }
    let found;
    try {
      found = await lookup(row.txHash);
    } catch {
      unresolved += 1;
      continue;
    }
    const reason = legacyReason(found);
    if (reason === 'unresolved') {
      unresolved += 1;
      continue;
    }
    if (!reason) continue;
    const prior = row.state;
    await withLock(row.paymentRef, async () => {
      const wrote = updateLeaf(dir, row.paymentRef, (target) => {
        if (!target || target.receiptId != null) return;
        if (target.state === 'retired' || !OPEN.has(target.state)) return;
        target.retiredFrom = target.state;
        target.retiredReason = reason;
        target.state = 'retired';
      }, io);
      if (wrote && wrote.ok && wrote.row && wrote.row.state === 'retired' && wrote.row.retiredFrom === prior) retired += 1;
    });
  }
  const fields = { retired, unresolved };
  try {
    if (typeof log === 'function') log(fields, 'v13 retire pass');
  } catch { /* the counts are already decided */ }
  return { retired, unresolved, threw: false };
}
