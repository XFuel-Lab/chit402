/**
 * Public copies of /health, /stats, and /stats/door.
 * Exact volume, revenue, fees, payers, mix, tokens, proofs, COGS, floats,
 * uptime, server name, and fee configuration stay on the house owner route.
 */

import { pendingStatementEnabled } from './pending-statement.js';

export function receiptVolumeBucket(count) {
  const n = Number(count);
  const value = Number.isFinite(n) && n > 0 ? n : 0;
  if (value < 100) return '<100 receipts';
  if (value < 1000) return '<1k receipts';
  if (value < 10000) return '<10k receipts';
  return '>=10k receipts';
}

export function publicStatsBody(count) {
  return { receipts: receiptVolumeBucket(count) };
}

export function unacknowledgedQuarantineCount(log) {
  const block = log?.quarantined_heads;
  if (!block) return 0;
  if (Array.isArray(block.heads)) {
    return block.heads.filter((row) => row?.acknowledged !== true).length;
  }
  return Number(block.unacknowledged ?? block.count) || 0;
}

export function healthIsDegraded(log) {
  return (Number(log?.consecutive_failures) > 0)
    || !!log?.last_error
    || unacknowledgedQuarantineCount(log) > 0;
}

function publicCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function safeAnchorCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function v13AnchorFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!safeAnchorCount(value.epoch) || !safeAnchorCount(value.hour_start) || !safeAnchorCount(value.size)) return null;
  if (!safeAnchorCount(value.pending_leaves) || typeof value.released !== 'boolean') return null;
  const body = {
    epoch: value.epoch,
    hour_start: value.hour_start,
    size: value.size,
    released: value.released,
    pending_leaves: value.pending_leaves,
  };
  if (pendingStatementEnabled() === true) {
    body.anchor_overdue = safeAnchorCount(value.anchor_overdue) ? value.anchor_overdue : 0;
  }
  return body;
}

export function publicHealthBody({
  degraded = false,
  lastAnchoredRoot = null,
  lastAnchoredTx = null,
  quarantinedHeads = null,
  anchorLagS = 0,
  unanchoredLeaves = 0,
  receiptFailures = 0,
  issuanceCap = null,
  anchorStall = null,
  legacyUnreleased = 0,
  v13Anchor = null,
  bookLoad = null,
  refundPersistFailures = 0,
  refundAmountCapped = 0,
} = {}) {
  const body = {
    status: degraded ? 'degraded' : 'ok',
    last_anchored_root: lastAnchoredRoot ?? null,
    last_anchored_tx: lastAnchoredTx ?? null,
    free_tier: 'available',
    anchor_lag_s: publicCount(anchorLagS),
    unanchored_leaves: publicCount(unanchoredLeaves),
    receipt_failures: publicCount(receiptFailures),
    issuance: {
      cap: issuanceCap || { hour_used: 0, day_used: 0, state: 'off' },
    },
  };
  if (
    anchorStall === 'anchor_reverted'
    || anchorStall === 'anchor_nonce_conflict'
    || anchorStall === 'anchor_nonce_retired'
    || anchorStall === 'anchor_stalled'
  ) {
    body.anchor_stall = anchorStall;
  }
  if (anchorStall === 'anchor_bump_spent') body.anchor_stall = anchorStall;
  if (anchorStall === 'anchor_hold_unreadable') body.anchor_stall = anchorStall;
  if (Number.isSafeInteger(legacyUnreleased) && legacyUnreleased > 0) {
    body.legacy_unreleased_epochs = legacyUnreleased;
  }
  // Absent when nothing is quarantined, so a clean boot keeps the extra list off.
  // An acknowledged head stays in the list. It does not flip status to degraded.
  if (quarantinedHeads && Number(quarantinedHeads.count) > 0) {
    const heads = Array.isArray(quarantinedHeads.heads) ? quarantinedHeads.heads : [];
    body.quarantined_heads = {
      count: Number(quarantinedHeads.count),
      heads: heads.map((row) => ({
        epoch: row.epoch,
        tree_size: row.tree_size,
        prefix_size: row.prefix_size,
        acknowledged: row.acknowledged === true,
      })),
    };
  }
  const anchor = v13AnchorFields(v13Anchor);
  if (anchor) body.v13_anchor = anchor;
  if (bookLoad === 'degraded') body.book_load = 'degraded';
  if (Number.isSafeInteger(refundPersistFailures) && refundPersistFailures > 0) {
    body.refund_persist_failures = refundPersistFailures;
  }
  if (Number.isSafeInteger(refundAmountCapped) && refundAmountCapped > 0) {
    body.refund_amount_capped = refundAmountCapped;
  }
  return body;
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Coarse public page. The bucket is the only figure. */
export function renderPublicStatsHtml(count) {
  const bucket = receiptVolumeBucket(count);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Chit</title>
  <meta name="robots" content="noindex" />
</head>
<body>
  <p>Receipt volume: ${esc(bucket)}</p>
</body>
</html>`;
}
