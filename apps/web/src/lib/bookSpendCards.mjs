/**
 * Compact /book spend cards below 640px. Desktop table markup stays separate.
 * Expand state is one open row at a time. No data or copy changes.
 */

import { formatUsd } from './agentBookCore.mjs';

export const SPEND_CARD_MOBILE_MAX_PX = 639;
export const SPEND_CARD_DESKTOP_MIN_PX = 640;
export const SPEND_CARD_TAP_MIN_PX = 44;

/**
 * Phone-card USD. Cents stay two decimals (`$4.20`). Sub-cent USDC such as
 * `$0.002` stays as formatUsd prints it. Desktop table formatting is unchanged.
 */
export function formatSpendCardUsd(atomic) {
  const raw = formatUsd(atomic);
  const match = /^(-?)\$(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return raw;
  const frac = match[3] || '';
  if (frac.length > 2) return raw;
  return `${match[1]}$${match[2]}.${frac.padEnd(2, '0')}`;
}

/** Rewrite every USD token in a card line to the same two-decimal rule. */
export function spendCardRewriteUsd(text) {
  if (text == null) return '';
  return String(text).replace(/\$(\d+)(?:\.(\d+))?/g, (full, whole, frac = '') => {
    if (frac.length > 2) return full;
    return `$${whole}.${frac.padEnd(2, '0')}`;
  });
}

/** Apply a card-only cap-line rewrite when the caller passed a function. */
export function applySpendCardCapLine(rawCapLine, rewriteCapLine) {
  return rawCapLine && typeof rewriteCapLine === 'function' ? rewriteCapLine(rawCapLine) : rawCapLine;
}

export function isSpendCardMobileWidth(width) {
  const n = Number(width);
  return Number.isFinite(n) && n > 0 && n < SPEND_CARD_DESKTOP_MIN_PX;
}

export function nextSpendCardExpandedId(currentId, taskId) {
  const next = taskId == null ? '' : String(taskId);
  if (!next) return currentId == null || currentId === '' ? null : String(currentId);
  const current = currentId == null || currentId === '' ? null : String(currentId);
  return current === next ? null : next;
}

export function spendCardIsExpanded(expandedId, taskId) {
  if (expandedId == null || expandedId === '' || taskId == null || taskId === '') return false;
  return String(expandedId) === String(taskId);
}

export function spendCardAgentName(row) {
  const name = row && (row.agent_name || row.agent_id);
  const text = name == null ? '' : String(name).trim();
  return text || 'Agent';
}

export function spendCardWhatBought(row) {
  const text = row && row.what_bought != null ? String(row.what_bought).trim() : '';
  return text || 'Paid call';
}

export function spendCardAmountText(row, hideAmount, formatAmount) {
  if (hideAmount) return 'Hidden';
  const amount = row && row.payment ? row.payment.amount : null;
  if (amount) {
    return typeof formatAmount === 'function' ? formatAmount(String(amount)) : String(amount);
  }
  return 'Amount unavailable';
}

export function spendCardIsSample(row, canVerify) {
  if (!row || !row.task_id) return false;
  if (typeof canVerify !== 'function') return false;
  return canVerify(row.task_id) !== true;
}

export function spendCardPanelId(taskId) {
  const raw = taskId == null ? 'row' : String(taskId);
  const safe = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'row';
  return `book-spend-card-panel-${safe}`;
}

export function spendCardToggleLabel(row, expanded, detail = {}) {
  const agent = spendCardAgentName(row);
  const what = spendCardWhatBought(row);
  const action = expanded ? 'Collapse' : 'Expand';
  const parts = [`${action} spend details for ${agent}: ${what}`];
  if (detail.amount) parts.push(String(detail.amount));
  if (detail.status) parts.push(String(detail.status));
  if (detail.when) parts.push(String(detail.when));
  if (detail.rail) parts.push(String(detail.rail));
  if (detail.sample) parts.push('Sample');
  return parts.join(', ');
}

export function spendCardWhen(iso, now = Date.now()) {
  if (!iso) return 'Unknown time';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return String(iso);
  const delta = Math.max(0, now - ts);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (delta < minute) return 'Just now';
  if (delta < hour) return `${Math.floor(delta / minute)}m ago`;
  if (delta < day) return `${Math.floor(delta / hour)}h ago`;
  if (delta < 7 * day) return `${Math.floor(delta / day)}d ago`;
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric' });
}
