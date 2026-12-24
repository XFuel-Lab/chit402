/**
 * Possession-gated last-N spend pack for one agent_id.
 *
 * Not a public index. Demo / unmetered / collected:false never appear.
 * Verify only: the injected verify function decides possession. This
 * module does not hold or name a signing secret.
 *
 * Cap window: prepaid_ceiling — spent is the sum of all collected amounts
 * for this agent_id; remaining = max(0, Y − spent) when budget Y is set.
 * Null/absent Y = unlimited. Raising Y lifts the ceiling; spent does not reset.
 */

import crypto from 'crypto';
import { clampBookLimit, BOOK_MAX_LIMIT, deriveEvidence, BOOK_EVIDENCE, entryQualifiesForTotals } from './usage-settled.js';
import { DEFAULT_FLOOR_UNITS } from './pricing.js';
import { buildVerifyUrl, explorerUrlForRef, safeExplorerUrl } from './receipt.js';
import { bookFulfillmentRowOf } from './fulfillment-receipt.js';
import {
  selectBookWindow,
  coverageCsvPreamble,
  renderCoverageSection,
} from './export-coverage.js';
import { receiptLaneForEntry } from './receipt-lane.js';
import { getReceiptMerkleTree } from './receipt-merkle.js';

export { clampBookLimit, BOOK_DEFAULT_LIMIT, BOOK_MAX_LIMIT } from './usage-settled.js';
export { deriveEvidence, BOOK_EVIDENCE } from './usage-settled.js';

export const BOOK_HMAC_PREFIX = 'xfuel-book';
export const ALLOWANCE_HMAC_PREFIX = 'xfuel-allowance';

/**
 * Fixed JSON body for the HTTP 401 on book read, budget set, and export.
 * readAgentBook, setAgentBudget, and exportAgentBook still return
 * { status: 401, body: null }. server.js is the only sender.
 * Message text is the approved wording. error and docs stay fixed.
 */
// LOCKED
export const BOOK_POSSESSION_REQUIRED_BODY = Object.freeze({
  error: 'possession_required',
  message: 'Send your Chit402 book session from POST /v1/agents/register',
  docs: 'https://www.chit402.com/docs/private-spend',
});
/** Cap spend window id — prepaid ceiling on collected sum (not calendar-month). */
export const CAP_WINDOW = 'prepaid_ceiling';
/** Hop floor in USDC atomic units ($0.002). */
export const DOOR_FLOOR_UNITS = BigInt(DEFAULT_FLOOR_UNITS);

/** Canonical HMAC payload: agent_id + window. */
export function bookHmacPayload(agentId, window) {
  return `${BOOK_HMAC_PREFIX}:${Number(agentId)}:${Number(window)}`;
}

/**
 * Canonical HMAC payload for remaining-allowance (verify only).
 * Unlimited remaining is encoded as `-`.
 */
export function allowanceHmacPayload(agentId, remaining, asOf) {
  const rem = remaining == null ? '-' : String(remaining);
  return `${ALLOWANCE_HMAC_PREFIX}:${Number(agentId)}:${rem}:${String(asOf)}`;
}

/**
 * Verify a remaining-allowance HMAC. Receipt-verify style: checked/valid only.
 * Key is the possession session — no new signing secret.
 * @param {{ agentId: number, remaining: string|null, asOf: string, signature: string }} claim
 * @param {string} session
 */
export function verifyAllowanceHmac(claim, session) {
  if (!session || typeof session !== 'string') {
    return { checked: false, valid: null, reason: 'no_verify_key' };
  }
  const sig = claim?.signature;
  if (!sig) return { checked: false, valid: null, reason: 'no_signature' };
  const digest = crypto
    .createHmac('sha256', session)
    .update(allowanceHmacPayload(claim.agentId, claim.remaining, claim.asOf))
    .digest('hex');
  const recomputed = `sha256=${digest}`;
  const a = Buffer.from(String(sig).toLowerCase());
  const b = Buffer.from(recomputed.toLowerCase());
  const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { checked: true, valid, expected: String(sig), recomputed };
}

const BOOK_EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/i;

function sameBookParty(a, b) {
  if (a == null || b == null) return false;
  const left = String(a).trim();
  const right = String(b).trim();
  if (!left || !right) return false;
  if (BOOK_EVM_ADDRESS.test(left) && BOOK_EVM_ADDRESS.test(right)) {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

function feePayerOf(entry) {
  const raw = entry?.fee_payer
    || entry?.receipt_snapshot?.payment?.fee_payer
    || null;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function addAmount(acc, v) {
  try {
    return acc + BigInt(String(v ?? '0').trim() || '0');
  } catch {
    return acc;
  }
}

async function rowOf(entry, { weekly = false } = {}) {
  const evidence = deriveEvidence(entry);
  const isBlocked = evidence === BOOK_EVIDENCE.POLICY_BLOCKED;
  const isA2aEscrow = evidence === BOOK_EVIDENCE.A2A_ESCROW;
  const isUnverified = evidence === BOOK_EVIDENCE.UNVERIFIED;
  const isArrivalUnverified = evidence === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED;
  const isRecordedBySettle = evidence === BOOK_EVIDENCE.RECORDED_BY_SETTLE;
  const isInflow = evidence === BOOK_EVIDENCE.INFLOW_CLAIMED;
  const hideAmount = isUnverified || isArrivalUnverified;
  const explorerUrl = safeExplorerUrl(entry.explorer_url, entry.payment_ref);
  const row = {
    task_id: entry.task_id,
    ...(entry.seq != null ? { seq: entry.seq } : {}),
    ...(entry.prev_hash ? { prev_hash: entry.prev_hash } : {}),
    ...(entry.row_hash ? { row_hash: entry.row_hash } : {}),
    ...(entry.book_chain ? { book_chain: entry.book_chain } : {}),
    ...(entry.act ? { act: entry.act } : {}),
    ...(entry.authority ? { authority: entry.authority } : {}),
    ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
    ...(entry.corrects ? { corrects: entry.corrects } : {}),
    evidence,
    payment: {
      ref: entry.payment_ref ?? null,
      rail: entry.rail ?? null,
      amount: hideAmount ? null : (entry.amount ?? null),
      ...(entry.settled_amount != null && entry.settled_amount !== ''
        ? { settled_amount: String(entry.settled_amount) }
        : {}),
      ...(entry.chain ? { chain: entry.chain } : {}),
      ...(entry.amount_xno ? { amount_xno: entry.amount_xno } : {}),
      ...(entry.amount_raw ? { amount_raw: entry.amount_raw } : {}),
      ...(entry.block_hash ? { block_hash: entry.block_hash } : {}),
      ...(entry.usd_estimate ? { usd_estimate: entry.usd_estimate } : {}),
      ...(explorerUrl ? { explorer_url: explorerUrl } : {}),
    },
    collected_at: entry.collected_at || entry.recorded_at || null,
  };
  if (entry.model || entry.hub) {
    row.route = {};
    if (entry.model) row.route.model = entry.model;
    if (entry.hub) row.route.hub = entry.hub;
  }
  if (entry.parent_ref) {
    row.parent_ref = entry.parent_ref;
  }
  if (entry.intent_id) {
    row.intent_id = entry.intent_id;
  }
  if (entry.attempt_index != null) {
    row.attempt_index = entry.attempt_index;
  }
  const fulfillmentRow = bookFulfillmentRowOf(entry);
  if (fulfillmentRow) row.fulfillment = fulfillmentRow;
  if (entry.issuance_commitment) row.issuance_commitment = entry.issuance_commitment;
  if (entry.dispute_window) row.dispute_window = entry.dispute_window;
  if (entry.payer) {
    row.payer_wallet = entry.payer;
  }
  const feePayer = feePayerOf(entry);
  if (feePayer && entry.payer && !sameBookParty(feePayer, entry.payer)) {
    row.fee_payer = feePayer;
    row.gas_sponsor = feePayer;
  }
  if (evidence === BOOK_EVIDENCE.REFUND_OWED || entry.refund_status === 'owed') {
    row.refund_status = 'owed';
    row.collected = false;
    row.refund = entry.refund || {
      refund_status: 'owed',
      amount: entry.amount != null ? String(entry.amount) : null,
      payer: entry.payer || null,
      payment_ref: entry.payment_ref || null,
    };
  }
  if (entry.replay_events?.length) {
    row.replay_events = entry.replay_events;
    row.replay_count = entry.replay_events.length;
  }
  if (isRecordedBySettle) {
    row.recorded_by = 'settle';
    row.arrival_status = entry.arrival_status || 'pending';
    if (entry.ingress_receipt) row.ingress_receipt = entry.ingress_receipt;
  }
  if (isArrivalUnverified) {
    row.arrival_status = 'unverified';
    row.omission_rule = 'no_ingress_receipt_at_cutoff';
  }
  if (isInflow && entry.inflow_claim) {
    row.inflow_claim = entry.inflow_claim;
    row.bucket = entry.bucket || entry.inflow_claim.bucket;
    if (entry.inflow_corrections?.length) {
      row.inflow_corrections = entry.inflow_corrections;
    }
  }
  if (isBlocked) {
    row.event = 'policy_blocked';
    row.policy_code = entry.policy_code || 'policy_blocked';
    row.reason = entry.reason || null;
    row.collected = false;
    if (entry.anchor) row.anchor = entry.anchor;
    if (entry.amount_requested != null) row.amount_requested = String(entry.amount_requested);
    if (entry.refusal?.refusal_id) {
      row.refusal_id = entry.refusal.refusal_id;
      row.refusal_verify_path = `/refusal/${entry.refusal.refusal_id}`;
    }
    if (entry.policy_key) row.policy_key = entry.policy_key;
    if (entry.spent_atomic != null) row.spent_atomic = String(entry.spent_atomic);
    if (entry.cap_atomic != null) row.cap_atomic = String(entry.cap_atomic);
    if (entry.period_start) row.period_start = entry.period_start;
  } else if (isA2aEscrow && entry.a2a_escrow) {
    row.event = 'a2a_escrow';
    row.a2a_escrow = entry.a2a_escrow;
    row.collected = false;
    if (entry.a2a_escrow.verify_url) row.verify_url = entry.a2a_escrow.verify_url;
  } else if (evidence === BOOK_EVIDENCE.BOARD_STAMP
    || evidence === BOOK_EVIDENCE.BOARD_POST
    || evidence === BOOK_EVIDENCE.BOARD_COMMENT
    || evidence === BOOK_EVIDENCE.BOARD_OPS
    || evidence === BOOK_EVIDENCE.BOARD_BID
    || evidence === BOOK_EVIDENCE.BOARD_PICK
    || evidence === BOOK_EVIDENCE.BOARD_CLOSE) {
    row.event = entry.event || evidence;
    row.board = entry.board || null;
    row.collected = (evidence === BOOK_EVIDENCE.BOARD_STAMP || evidence === BOOK_EVIDENCE.BOARD_CLOSE) && entry.collected === true;
    if (entry.board?.verify_url) row.verify_url = entry.board.verify_url;
  } else if (hideAmount) {
    row.collected = false;
  } else if (isRecordedBySettle) {
    row.collected = false;
  } else if (evidence === BOOK_EVIDENCE.REFUND_OWED || entry.refund_status === 'owed') {
    row.collected = false;
  } else if (evidence === BOOK_EVIDENCE.OPENROUTER_REPORTED) {
    row.collected = false;
    row.source = 'openrouter_broadcast';
  } else {
    row.collected = true;
  }
  if (row.collected === true && entry.refund?.reason === 'overpaid' && entry.refund.refund_status === 'owed') {
    row.refund = entry.refund;
    row.refund_status = 'owed';
  }
  row.receipt_lane = await receiptLaneForEntry(entry, { tree: getReceiptMerkleTree() });
  if (weekly) row.payee = weeklyPayeeOf(entry);
  return row;
}

/**
 * Totals for the returned window: count, USDC sum, by rail.
 * @param {object[]} entries
 */
export function totalsOf(entries) {
  const byRail = {};
  let usdcSum = 0n;
  let count = 0;
  for (const e of entries) {
    if (!entryQualifiesForTotals(e)) continue;
    count += 1;
    const rail = String(e.rail || 'usdc').toLowerCase();
    if (!byRail[rail]) byRail[rail] = { count: 0, amount: 0n };
    byRail[rail].count += 1;
    byRail[rail].amount = addAmount(byRail[rail].amount, e.amount);
    // Nano raw is a different unit. It stays on by_rail and off the USDC sum.
    if (rail !== 'nano') usdcSum = addAmount(usdcSum, e.amount);
  }
  const by_rail = {};
  for (const [rail, v] of Object.entries(byRail)) {
    by_rail[rail] = { count: v.count, amount: v.amount.toString() };
  }
  return {
    count,
    usdc_sum: usdcSum.toString(),
    by_rail,
  };
}

/**
 * Payee for a ledger row: explicit counterparty, otherwise the hub
 * (inference vendor or foreign endpoint host).
 * @param {object} entry
 * @returns {string|null}
 */
export function payeeOfEntry(entry) {
  const explicit = entry?.payee || entry?.pay_to || entry?.endpoint;
  if (explicit != null && String(explicit).trim()) return String(explicit).trim().toLowerCase();
  const hub = entry?.hub;
  if (hub != null && String(hub).trim()) return String(hub).trim().toLowerCase();
  return null;
}

const WEEKLY_OWED_DIGITS = /^[0-9]+$/;
const WEEKLY_EVM_ADDRESS = /^0x[0-9a-fA-F]+$/;

/**
 * Trim. Lowercase only a `0x` hex address so Solana and Nano keep case.
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeWeeklyPayee(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (WEEKLY_EVM_ADDRESS.test(trimmed)) return trimmed.toLowerCase();
  return trimmed;
}

function firstPayeeText(entry) {
  for (const value of [entry?.payee, entry?.pay_to, entry?.endpoint, entry?.hub]) {
    if (value == null) continue;
    const text = String(value);
    if (text.trim()) return text;
  }
  return null;
}

/**
 * Weekly counterparty. Foreign ingest prefers the receipt payee.
 * Anything else uses the payee / pay_to / endpoint / hub rule, without
 * lowercasing Solana or Nano.
 * @param {object} entry
 * @returns {string|null}
 */
export function weeklyPayeeOf(entry) {
  if (deriveEvidence(entry) === BOOK_EVIDENCE.FOREIGN_INGEST) {
    const snap = entry?.receipt_snapshot?.payment?.payee;
    if (typeof snap === 'string' && snap.trim()) return normalizeWeeklyPayee(snap);
  }
  return normalizeWeeklyPayee(firstPayeeText(entry));
}

function weeklyDigit(value) {
  if (typeof value !== 'string' || !WEEKLY_OWED_DIGITS.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/** Overpaid settle: the row stays collected and the excess lives on refund. */
function isOverpaidOwed(entry) {
  return entry?.collected === true
    && entry?.refund?.reason === 'overpaid'
    && entry?.refund?.refund_status === 'owed';
}

function isWeeklyOwed(entry) {
  return deriveEvidence(entry) === BOOK_EVIDENCE.REFUND_OWED || isOverpaidOwed(entry);
}

/**
 * Atomic USDC owed for one row, or null when the amount cannot be read.
 * Overpaid never falls back to `entry.amount` (that is the fee, not the excess).
 * @returns {bigint|null}
 */
function weeklyOwedAtomic(entry) {
  const named = weeklyDigit(entry?.refund?.amount);
  if (named != null) return named;
  if (isOverpaidOwed(entry)) {
    const settled = weeklyDigit(entry?.settled_amount);
    const fee = weeklyDigit(entry?.amount);
    if (settled != null && fee != null && settled > fee) return settled - fee;
    return null;
  }
  if (deriveEvidence(entry) === BOOK_EVIDENCE.REFUND_OWED) {
    return weeklyDigit(entry?.amount);
  }
  return null;
}

function rowTimeMs(entry) {
  const raw = entry?.collected_at || entry?.recorded_at || '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Additive weekly fields over the full scoped set.
 * @param {object[]} rows
 * @param {{ from?: string|null, history?: object[]|null }} [opts]
 */
function weeklySummaryFields(rows, { from = null, history = null } = {}) {
  /** @type {Map<string, { payee: string, spend: bigint, payments: number, nano_payments: number }>} */
  const groups = new Map();
  let unlabeled = 0;
  for (const entry of rows) {
    if (!entryQualifiesForTotals(entry)) continue;
    const payee = weeklyPayeeOf(entry);
    if (!payee) {
      unlabeled += 1;
      continue;
    }
    let group = groups.get(payee);
    if (!group) {
      group = { payee, spend: 0n, payments: 0, nano_payments: 0 };
      groups.set(payee, group);
    }
    group.payments += 1;
    const rail = String(entry.rail || 'usdc').toLowerCase();
    if (rail === 'nano') group.nano_payments += 1;
    else group.spend = addAmount(group.spend, entry.amount);
  }
  const ranked = [...groups.values()].sort((a, b) => {
    if (a.spend === b.spend) {
      if (a.payee < b.payee) return -1;
      if (a.payee > b.payee) return 1;
      return 0;
    }
    return a.spend > b.spend ? -1 : 1;
  });
  const top_payees = ranked.slice(0, 5).map((group) => ({
    payee: group.payee,
    spend_atomic: group.spend.toString(),
    payments: group.payments,
    nano_payments: group.nano_payments,
  }));

  let payees_new = null;
  let payees_repeat = null;
  if (from) {
    const fromMs = Date.parse(from);
    const seenBefore = new Set();
    if (Number.isFinite(fromMs)) {
      for (const entry of Array.isArray(history) ? history : []) {
        if (!entryQualifiesForTotals(entry)) continue;
        const ms = rowTimeMs(entry);
        if (ms == null || ms >= fromMs) continue;
        const payee = weeklyPayeeOf(entry);
        if (payee) seenBefore.add(payee);
      }
    }
    let nNew = 0;
    let nRepeat = 0;
    for (const payee of groups.keys()) {
      if (seenBefore.has(payee)) nRepeat += 1;
      else nNew += 1;
    }
    payees_new = nNew;
    payees_repeat = nRepeat;
  }

  let owedCount = 0;
  let owed = 0n;
  let owedUnavailable = 0;
  let blocked = 0;
  for (const entry of rows) {
    if (deriveEvidence(entry) === BOOK_EVIDENCE.POLICY_BLOCKED) blocked += 1;
    if (!isWeeklyOwed(entry)) continue;
    owedCount += 1;
    const part = weeklyOwedAtomic(entry);
    if (part == null) owedUnavailable += 1;
    else owed += part;
  }

  return {
    top_payees,
    payees_distinct: groups.size + (unlabeled > 0 ? 1 : 0),
    payees_unlabeled: unlabeled,
    payees_new,
    payees_repeat,
    owed_count: owedCount,
    owed_atomic: owed.toString(),
    owed_amount_unavailable_count: owedUnavailable,
    blocked_count: blocked,
  };
}

/**
 * Window aggregate for the principal dashboard. Counts the full scoped
 * set (not the last-N page). Spend matches totalsOf: proven collected
 * USDC, nano excluded from the USD sum. A receipt verifies when evidence
 * is collected or foreign_ingest.
 *
 * @param {object[]} entries — raw ledger rows already inside the window
 * @param {{ from?: string|null, to?: string|null, weekly?: boolean, history?: object[]|null }} [meta]
 *        `weekly` adds payee totals over this same set. Omit it and the
 *        object stays the fields below, in this order.
 */
export function summarizeBookWindow(entries, { from = null, to = null, weekly = false, history = null } = {}) {
  const rows = Array.isArray(entries) ? entries : [];
  let spend = 0n;
  let payments = 0;
  const payees = new Set();
  let verified = 0;
  for (const entry of rows) {
    const evidence = deriveEvidence(entry);
    if (evidence === BOOK_EVIDENCE.COLLECTED || evidence === BOOK_EVIDENCE.FOREIGN_INGEST) {
      verified += 1;
    }
    if (!entryQualifiesForTotals(entry)) continue;
    payments += 1;
    const rail = String(entry.rail || 'usdc').toLowerCase();
    if (rail !== 'nano') spend = addAmount(spend, entry.amount);
    const payee = payeeOfEntry(entry);
    if (payee) payees.add(payee);
  }
  const receipts = rows.length;
  const verified_percent = receipts === 0
    ? 0
    : Math.round((verified * 1000) / receipts) / 10;
  const summary = {
    from: from || null,
    to: to || null,
    spend_atomic: spend.toString(),
    payments,
    vendors_paid: payees.size,
    receipts,
    receipts_verified: verified,
    verified_percent,
  };
  if (weekly !== true) return summary;
  return Object.assign(summary, weeklySummaryFields(rows, { from: summary.from, history }));
}

/**
 * Group book rows by intent_id for treasury view.
 * @param {object[]} entries — raw ledger entries
 */
export function groupEntriesByIntent(entries) {
  const intents = {};
  for (const e of entries) {
    const id = e.intent_id;
    if (!id) continue;
    if (!intents[id]) {
      intents[id] = { intent_id: id, attempts: [], collected_count: 0, blocked_count: 0 };
    }
    const attempt = {
      task_id: e.task_id,
      attempt_index: e.attempt_index ?? null,
      evidence: deriveEvidence(e),
      collected: e.collected === true && deriveEvidence(e) === BOOK_EVIDENCE.COLLECTED,
      event: e.event || null,
      amount: (deriveEvidence(e) === BOOK_EVIDENCE.UNVERIFIED
        || deriveEvidence(e) === BOOK_EVIDENCE.ARRIVAL_UNVERIFIED) ? null : (e.amount ?? null),
      policy_code: e.policy_code || null,
      policy_key: e.policy_key || null,
      spent_atomic: e.spent_atomic != null ? String(e.spent_atomic) : null,
      cap_atomic: e.cap_atomic != null ? String(e.cap_atomic) : null,
      period_start: e.period_start || null,
    };
    intents[id].attempts.push(attempt);
    if (deriveEvidence(e) === BOOK_EVIDENCE.POLICY_BLOCKED) intents[id].blocked_count += 1;
    else if (deriveEvidence(e) === BOOK_EVIDENCE.COLLECTED
      || deriveEvidence(e) === BOOK_EVIDENCE.INFLOW_CLAIMED) intents[id].collected_count += 1;
  }
  return intents;
}

function heldAtomicOf(held) {
  if (held == null || held === '') return 0n;
  if (typeof held === 'bigint') return held > 0n ? held : 0n;
  try {
    const n = BigInt(String(held).trim() || '0');
    return n > 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

function withHeld(view, held) {
  if (held > 0n) view.held = held.toString();
  return view;
}

/**
 * Cap / spent / remaining for one agent under prepaid_ceiling.
 * `held` is open reservations. Remaining is cap − settled − held.
 * A zero hold leaves the view unchanged (no `held` field).
 * @param {{ budget?: string|null }} identity
 * @param {bigint} spent
 * @param {bigint | string | number} [held]
 */
export function capViewOf(identity, spent, held = 0n) {
  const spentStr = spent.toString();
  const heldBi = heldAtomicOf(held);
  const committed = spent + heldBi;
  const raw = identity?.budget;
  if (raw == null || raw === '') {
    return withHeld({
      window: CAP_WINDOW,
      cap: null,
      spent: spentStr,
      remaining: null,
    }, heldBi);
  }
  let cap;
  try {
    cap = BigInt(String(raw).trim());
  } catch {
    return withHeld({
      window: CAP_WINDOW,
      cap: null,
      spent: spentStr,
      remaining: null,
    }, heldBi);
  }
  const remaining = cap > committed ? cap - committed : 0n;
  return withHeld({
    window: CAP_WINDOW,
    cap: cap.toString(),
    spent: spentStr,
    remaining: remaining.toString(),
  }, heldBi);
}

function annotateBookSupersession(body, ledger) {
  if (!body || typeof ledger?.supersessionOf !== 'function' || !Array.isArray(body.entries)) {
    return body;
  }
  body.entries = body.entries.map((row) => ({
    ...row,
    supersession: ledger.supersessionOf(row.task_id),
  }));
  return body;
}

function packAllowance(agentId, remaining, session) {
  const as_of = new Date().toISOString();
  const digest = crypto
    .createHmac('sha256', session)
    .update(allowanceHmacPayload(agentId, remaining, as_of))
    .digest('hex');
  return {
    agent_id: Number(agentId),
    remaining: remaining == null ? null : String(remaining),
    as_of,
    signature: {
      alg: 'HMAC-SHA256',
      value: `sha256=${digest}`,
    },
  };
}

/**
 * @param {object[]} entries
 * @param {number} agentId
 * @param {number} limit
 * @param {{
 *   identity?: object|null,
 *   spent?: bigint,
 *   held?: bigint | string | number,
 *   session?: string|null,
 * }} [extra]
 */
export async function packBook(entries, agentId, limit, extra = {}) {
  const spent = extra.spent != null ? extra.spent : 0n;
  const held = extra.held != null ? extra.held : 0n;
  const caps = capViewOf(extra.identity || null, spent, held);
  const intents = groupEntriesByIntent(entries);
  const body = {
    agent_id: Number(agentId),
    limit,
    entries: await Promise.all(entries.map((entry) => rowOf(entry, { weekly: extra.weekly === true }))),
    totals: totalsOf(entries),
    intents: Object.keys(intents).length > 0 ? intents : undefined,
    window: caps.window,
    cap: caps.cap,
    spent: caps.spent,
    remaining: caps.remaining,
  };
  // Open holds shrink remaining. Show the amount so spent + held + remaining = cap.
  // Absent when nothing is held, so a flag-off book stays the same shape.
  if (caps.held != null) body.held = caps.held;
  if (extra.session) {
    body.allowance = packAllowance(agentId, caps.remaining, extra.session);
    body.private_spend = {
      enabled: true,
      mode: 'vendor_blind',
      trust: 'gateway',
      note: 'Gateway-trusted vendor blind — not prompt confidentiality.',
    };
  }
  if (extra.coverage) body.coverage = extra.coverage;
  if (extra.sequence) body.sequence = extra.sequence;
  return body;
}

function scopeFromClaim(claim, limit) {
  return {
    limit,
    from: claim.from || null,
    to: claim.to || null,
    evidence: claim.evidence || null,
    intentId: claim.intent_id || claim.intentId || null,
  };
}

/**
 * Extract a possession claim from a request. Query-string secrets are ignored.
 * @param {object} req
 */
export function claimFromRequest(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const headers = req.headers || {};
  const session = body.session || headers['x-xfuel-session'] || null;
  const proof = body.proof || body.hmac || headers['x-xfuel-book-proof'] || null;
  const limit = body.limit ?? req.query?.limit;
  const from = body.from ?? req.query?.from ?? null;
  const to = body.to ?? req.query?.to ?? null;
  const evidence = body.evidence ?? req.query?.evidence ?? null;
  const intentId = body.intent_id ?? req.query?.intent_id ?? null;
  const hasBudget = Object.prototype.hasOwnProperty.call(body, 'budget')
    || Object.prototype.hasOwnProperty.call(body, 'cap')
    || Object.prototype.hasOwnProperty.call(body, 'Y');
  let budget;
  if (hasBudget) {
    budget = body.budget !== undefined ? body.budget
      : (body.cap !== undefined ? body.cap : body.Y);
  }
  return {
    session: session ? String(session) : null,
    proof: proof ? String(proof) : null,
    limit,
    budget: hasBudget ? budget : undefined,
    from: from ? String(from) : null,
    to: to ? String(to) : null,
    evidence: evidence ? String(evidence) : null,
    intent_id: intentId ? String(intentId) : null,
  };
}

/**
 * Resolve a bookable agent from session header/body (possession).
 * @param {object} req
 * @param {{ getBySession?: Function }} registry
 */
export function resolveBookableAgent(req, registry) {
  if (!registry || typeof registry.getBySession !== 'function') return null;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const headers = req.headers || {};
  const session = body.session || headers['x-xfuel-session'] || null;
  if (!session) return null;
  return registry.getBySession(String(session));
}

/**
 * True when remaining is known and below the $0.002 hop floor.
 * @param {string|null|undefined} remaining
 */
export function remainingBlocksDoor(remaining) {
  if (remaining == null || remaining === '') return false;
  try {
    return BigInt(String(remaining)) < DOOR_FLOOR_UNITS;
  } catch {
    return false;
  }
}

/**
 * Same possession gate readAgentBook uses, before a weekly 400 is sent.
 * Does not read the book and does not set a budget.
 */
export function gateBookRead(agentId, claim = {}, { verify, ledger } = {}) {
  const window = clampBookLimit(claim.limit);
  const session = claim.session ? String(claim.session) : null;
  const proof = claim.proof ? String(claim.proof) : null;
  if (!session && !proof) return { status: 401, body: null };
  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) return { status: 403, body: null };
  if (typeof verify !== 'function' || !ledger) return { status: 403, body: null };
  const checked = verify({ agentId: id, window, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    return { status: 403, body: null };
  }
  return { status: 200 };
}

/**
 * Read the house book for one agent_id.
 *
 * Unauth (no proof) → 401 empty. Wrong proof / unknown agent → 403 empty.
 * Does not leak whether the agent_id exists.
 *
 * @param {number|string} agentId
 * @param {{ session?: string|null, proof?: string|null, limit?: number }} claim
 * @param {{
 *   ledger: { listByAgent: Function, sumCollectedByAgent?: Function, collectVisible?: Function },
 *   verify: (claim: object) => { checked: boolean, valid: boolean|null },
 *   registry?: { get: Function },
 *   weekly?: boolean,
 * }} deps
 */
export async function readAgentBook(agentId, claim = {}, {
  ledger, verify, registry, heldAtomic = null, weekly = false,
} = {}) {
  const window = clampBookLimit(claim.limit);
  const session = claim.session ? String(claim.session) : null;
  const proof = claim.proof ? String(claim.proof) : null;
  if (!session && !proof) {
    return { status: 401, body: null };
  }

  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) {
    return { status: 403, body: null };
  }
  if (typeof verify !== 'function' || !ledger) {
    return { status: 403, body: null };
  }

  const checked = verify({ agentId: id, window, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    return { status: 403, body: null };
  }

  const scope = scopeFromClaim(claim, window);
  const selected = await selectBookWindow(ledger, id, scope);
  const entries = selected.entries;
  const identity = typeof registry?.get === 'function' ? registry.get(id) : null;
  const spent = typeof ledger.sumCollectedByAgent === 'function'
    ? ledger.sumCollectedByAgent(id)
    : 0n;
  let held = 0n;
  if (typeof heldAtomic === 'function') {
    try {
      const raw = heldAtomic(id);
      held = typeof raw === 'bigint' ? raw : BigInt(String(raw ?? '0'));
    } catch {
      held = 0n;
    }
  }
  const sessionKey = session || identity?.session || null;
  const body = await packBook(entries, id, window, {
    identity,
    spent,
    held,
    session: sessionKey,
    coverage: selected.coverage,
    sequence: typeof ledger.seqReport === 'function' ? ledger.seqReport(id) : null,
    weekly: weekly === true,
  });
  let history = null;
  if (weekly === true && typeof ledger.collectVisible === 'function') {
    const scan = ledger.collectVisible(id);
    history = Array.isArray(scan?.rows) ? scan.rows : [];
  }
  body.summary = summarizeBookWindow(selected.universe || entries, {
    from: claim.from || null,
    to: claim.to || null,
    weekly: weekly === true,
    history,
  });
  return {
    status: 200,
    body: annotateBookSupersession(body, ledger),
  };
}

/**
 * Possession-gated set of budget Y on an existing agent_id.
 * Null/empty clears (unlimited). Absent budget in claim → no-op (caller reads).
 *
 * @param {number|string} agentId
 * @param {{ session?: string|null, proof?: string|null, budget?: * }} claim
 * @param {{
 *   registry: { get: Function, setBudget: Function },
 *   verify: Function,
 * }} deps
 */
export function setAgentBudget(agentId, claim = {}, { registry, verify } = {}) {
  const session = claim.session ? String(claim.session) : null;
  const proof = claim.proof ? String(claim.proof) : null;
  if (!session && !proof) {
    return { status: 401, body: null };
  }
  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) {
    return { status: 403, body: null };
  }
  if (typeof verify !== 'function' || !registry || typeof registry.setBudget !== 'function') {
    return { status: 403, body: null };
  }
  const window = clampBookLimit(claim.limit);
  const checked = verify({ agentId: id, window, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    return { status: 403, body: null };
  }
  const result = registry.setBudget(id, claim.budget);
  if (!result.ok) {
    return { status: 403, body: null };
  }
  return { status: 200, identity: result.identity };
}

/**
 * Query lineage for a task. Possession-gated: only if the task belongs to the agent_id.
 *
 * @param {number|string} agentId
 * @param {string} taskId
 * @param {{ session?: string|null, proof?: string|null }} claim
 * @param {{
 *   ledger: { findByTask: Function, lineageOf: Function },
 *   verify: Function,
 * }} deps
 */
export async function queryLineage(agentId, taskId, claim = {}, { ledger, verify } = {}) {
  const session = claim.session ? String(claim.session) : null;
  const proof = claim.proof ? String(claim.proof) : null;
  if (!session && !proof) {
    return { status: 401, body: null };
  }

  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) {
    return { status: 403, body: null };
  }
  if (typeof verify !== 'function' || !ledger) {
    return { status: 403, body: null };
  }

  const window = clampBookLimit(50);
  const checked = verify({ agentId: id, window, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    return { status: 403, body: null };
  }

  const entry = ledger.findByTask(String(taskId));
  if (!entry || entry.agent_id !== id) {
    return { status: 403, body: null };
  }

  const lineage = ledger.lineageOf(String(taskId));
  const body = {
    agent_id: id,
    task_id: String(taskId),
    self: lineage.self ? await rowOf(lineage.self) : null,
    ancestors: await Promise.all(lineage.ancestors.map(rowOf)),
    descendants: await Promise.all(lineage.descendants.map(rowOf)),
    root: lineage.root ? await rowOf(lineage.root) : null,
    depth: lineage.ancestors.length,
    intent_id: lineage.intent_id || null,
    intent_attempts: await Promise.all((lineage.intent_attempts || []).map(rowOf)),
  };
  if (typeof ledger.supersessionOf === 'function') {
    const stamp = (row) => (row ? { ...row, supersession: ledger.supersessionOf(row.task_id) } : row);
    body.self = stamp(body.self);
    body.root = stamp(body.root);
    body.ancestors = body.ancestors.map(stamp);
    body.descendants = body.descendants.map(stamp);
    body.intent_attempts = body.intent_attempts.map(stamp);
    body.supersession = ledger.supersessionOf(String(taskId));
  }
  return { status: 200, body };
}

/**
 * Possession verifier bound to a registry. Uses the session issued at register.
 * HMAC is over agent_id + window. Verify only.
 *
 * @param {{ get: (id: number) => object|null }} registry
 */
export function bindBookVerifier(registry) {
  const filler = crypto.randomBytes(32);
  return function verify(claim) {
    const identity = registry.get(claim.agentId);
    const key = identity?.session || filler;
    if (claim.session) {
      const a = Buffer.from(String(claim.session));
      const b = Buffer.from(String(key));
      const valid = !!identity && a.length === b.length && crypto.timingSafeEqual(a, b);
      return { checked: true, valid };
    }
    if (claim.proof) {
      const digest = crypto
        .createHmac('sha256', key)
        .update(bookHmacPayload(claim.agentId, claim.window))
        .digest('hex');
      const expected = `sha256=${digest}`;
      const a = Buffer.from(String(claim.proof).toLowerCase());
      const b = Buffer.from(expected.toLowerCase());
      const valid = !!identity && a.length === b.length && crypto.timingSafeEqual(a, b);
      return { checked: true, valid };
    }
    return { checked: false, valid: null };
  };
}

/**
 * Build CSV export of collected book rows for accounting / audit.
 * @param {object[]} entries — raw ledger entries
 * @param {number} agentId
 * @param {string} baseUrl — gateway public base for verify_url
 */
export async function buildBookExportCsv(entries, agentId, baseUrl, coverage = null) {
  const header = 'task_id,evidence,collected_at,hub,model,amount,payment_ref,rail,bucket,payer_wallet,intent_id,attempt_index,policy_code,reason,policy_key,spent_atomic,cap_atomic,period_start,replay_count,verify_url,explorer_url,seq,prev_hash,row_hash,act,settled_by,settled,anchor_changed_since_binding,freeze,classification';
  const lines = [header];
  for (const e of entries) {
    const row = await rowOf(e);
    const verifyUrl = buildVerifyUrl(baseUrl, row.task_id);
    const explorerUrl = explorerUrlForRef(row.payment.ref) || '';
    const cols = [
      row.task_id,
      row.evidence,
      row.collected_at || '',
      row.route?.hub || '',
      row.route?.model || '',
      row.payment.amount ?? '',
      row.payment.ref || '',
      row.payment.rail || '',
      row.bucket || '',
      row.payer_wallet || '',
      row.intent_id || '',
      row.attempt_index ?? '',
      row.policy_code || '',
      row.reason || '',
      row.policy_key || '',
      row.spent_atomic ?? '',
      row.cap_atomic ?? '',
      row.period_start || '',
      row.replay_count ?? '',
      verifyUrl,
      explorerUrl,
      row.seq ?? '',
      row.prev_hash || '',
      row.row_hash || '',
      row.act || '',
      row.receipt_lane?.settled_by ?? '',
      row.receipt_lane?.settled == null ? '' : row.receipt_lane.settled,
      row.receipt_lane?.anchor_changed_since_binding == null ? '' : row.receipt_lane.anchor_changed_since_binding,
      row.receipt_lane?.freeze === true,
      row.receipt_lane?.classification || '',
    ].map(csvEscape);
    lines.push(cols.join(','));
  }
  return `${coverageCsvPreamble(coverage)}${lines.join('\n')}`;
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Build JSON audit pack for a book slice.
 * @param {object[]} entries
 * @param {number} agentId
 * @param {string} baseUrl
 * @param {{ policy?: object|null, totals?: object }} [opts]
 */
export async function buildBookAuditPack(entries, agentId, baseUrl, { policy = null, totals = null, coverage = null } = {}) {
  const rows = await Promise.all(entries.map(async (e) => {
    const row = await rowOf(e);
    return {
      task_id: row.task_id,
      seq: row.seq ?? null,
      act: row.act || null,
      prev_hash: row.prev_hash || null,
      row_hash: row.row_hash || null,
      evidence: row.evidence,
      collected_at: row.collected_at,
      hub: row.route?.hub || null,
      model: row.route?.model || null,
      amount: row.payment.amount,
      payment_ref: row.payment.ref,
      rail: row.payment.rail,
      bucket: row.bucket || null,
      payer_wallet: row.payer_wallet || null,
      ...(row.fee_payer ? { fee_payer: row.fee_payer, gas_sponsor: row.gas_sponsor || row.fee_payer } : {}),
      intent_id: row.intent_id || null,
      attempt_index: row.attempt_index ?? null,
      replay_count: row.replay_count ?? null,
      replay_events: row.replay_events || null,
      arrival_status: row.arrival_status || null,
      omission_rule: row.omission_rule || null,
      ingress_receipt: row.ingress_receipt || null,
      inflow_claim: row.inflow_claim || null,
      inflow_corrections: row.inflow_corrections || null,
      policy_code: row.policy_code || null,
      anchor: row.anchor || null,
      reason: row.reason || null,
      policy_key: row.policy_key || null,
      spent_atomic: row.spent_atomic ?? null,
      cap_atomic: row.cap_atomic ?? null,
      period_start: row.period_start || null,
      receipt_lane: row.receipt_lane || null,
      verify_url: row.verify_url || buildVerifyUrl(baseUrl, row.task_id),
      auditor_url: `${row.verify_url || buildVerifyUrl(baseUrl, row.task_id)}${String(row.verify_url || '').includes('?') ? '&' : '?'}format=auditor`,
      explorer_url: explorerUrlForRef(row.payment.ref),
      ...(row.fulfillment ? { fulfillment: row.fulfillment } : {}),
    };
  }));
  return {
    schema: 'chit402.book_audit.v1',
    agent_id: Number(agentId),
    exported_at: new Date().toISOString(),
    row_count: rows.length,
    coverage: coverage || null,
    totals: totals || totalsOf(entries),
    policy: policy || null,
    rows,
    attestation_note:
      'On-chain attestation is payment.ref + verify_url + issuer JWS on each receipt. '
      + 'Rows with evidence=UNVERIFIED lack proven payer/payment.ref/amount — never treat as zero payment. '
      + 'RECORDED_BY_SETTLE rows show the recorder claim until the paid call closes or ingress_receipt arrives; a closed settle is collected. '
      + 'ARRIVAL_UNVERIFIED rows are explicit omission at cutoff (no ingress_receipt) — visible, amount null, excluded from totals. '
      + 'inflow_claimed rows carry a signed bucket/allocation (no payment.ref) — corrections are append-only. '
      + 'receipt_lane is unsigned and sits beside seq. Ordering is seq + settled_by + (anchor_changed AND not settled). '
      + 'Boundary: complete over registry marks, blind to payments the registry never joined. '
      + 'freeze is true only when settled_by is receipt, the anchor changed after binding, and the row is not settled. '
      + 'classification unverifiable_from_registry means past expiry with settled_by, receipt_id, observed_tx_hash, and observed_transfer_id all null. That is not unpaid. '
      + 'Verify offline; no separate attestation chain in v1.',
  };
}

/**
 * Print-friendly HTML for audit pack (Print to PDF).
 * @param {object} pack — from buildBookAuditPack
 */
export function renderBookAuditHtml(pack) {
  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const rows = (pack.rows || []).map((r) => `
    <tr>
      <td>${esc(r.evidence)}</td>
      <td>${esc(r.collected_at)}</td>
      <td>${esc(r.hub)}</td>
      <td><code>${esc(r.model)}</code></td>
      <td style="text-align:right;font-family:monospace">${esc(r.amount)}</td>
      <td><a href="${esc(r.explorer_url || '#')}">${esc(r.payment_ref)}</a></td>
      <td><a href="${esc(r.verify_url)}">receipt</a> · <a href="${esc(r.auditor_url)}">auditor</a></td>
    </tr>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"/>
<title>Book audit — agent ${esc(pack.agent_id)}</title>
<style>
  @media print { body { margin: 0.5in; } }
  body { font-family: system-ui, sans-serif; font-size: 12px; color: #111; max-width: 900px; margin: 2rem auto; }
  h1 { font-size: 1.25rem; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; }
  th, td { border-bottom: 1px solid #ddd; padding: 0.4rem 0.5rem; text-align: left; }
  th { font-size: 0.75rem; text-transform: uppercase; color: #666; }
  .meta { color: #666; font-size: 0.85rem; margin: 0.5rem 0 1rem; }
  .note { background: #f5f5f5; padding: 0.75rem; border-radius: 4px; font-size: 0.85rem; margin-top: 1.5rem; }
</style>
</head><body>
<h1>Chit402 book audit — agent ${esc(pack.agent_id)}</h1>
<p class="meta">Exported ${esc(pack.exported_at)} · ${esc(pack.row_count)} rows · schema ${esc(pack.schema)}</p>
${pack.coverage ? renderCoverageSection(pack.coverage) : ''}
<table>
  <thead><tr><th>Evidence</th><th>Time</th><th>Hub</th><th>Model</th><th>Amount (µUSDC)</th><th>Payment</th><th>Links</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
<p class="note">${esc(pack.attestation_note)}</p>
</body></html>`;
}

/**
 * Possession-gated book export (CSV, JSON audit pack, or print HTML).
 *
 * @param {number|string} agentId
 * @param {{ session?: string|null, proof?: string|null, limit?: number, format?: string }} claim
 * @param {{ ledger, verify, registry?, policyStore?, baseUrl? }} deps
 */
export async function exportAgentBook(agentId, claim = {}, { ledger, verify, registry, policyStore, baseUrl } = {}) {
  const window = clampBookLimit(claim.limit ?? BOOK_MAX_LIMIT);
  const session = claim.session ? String(claim.session) : null;
  const proof = claim.proof ? String(claim.proof) : null;
  if (!session && !proof) {
    return { status: 401, body: null };
  }

  const id = Number(agentId);
  if (!Number.isInteger(id) || id < 1) {
    return { status: 403, body: null };
  }
  if (typeof verify !== 'function' || !ledger) {
    return { status: 403, body: null };
  }

  const checked = verify({ agentId: id, window, session, proof });
  if (!checked || checked.checked !== true || checked.valid !== true) {
    return { status: 403, body: null };
  }

  const format = String(claim.format || 'csv').toLowerCase();
  const scope = scopeFromClaim(claim, window);
  const selected = await selectBookWindow(ledger, id, scope);
  const entries = selected.entries;
  const policy = typeof policyStore?.get === 'function' ? policyStore.get(id) : null;
  const pubBase = baseUrl || '';
  const coverage = selected.coverage;

  if (format === 'json') {
    return {
      status: 200,
      contentType: 'application/json',
      body: await buildBookAuditPack(entries, id, pubBase, { policy, totals: totalsOf(entries), coverage }),
    };
  }
  if (format === 'html') {
    const pack = await buildBookAuditPack(entries, id, pubBase, { policy, totals: totalsOf(entries), coverage });
    return {
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: renderBookAuditHtml(pack),
    };
  }
  // default: csv
  return {
    status: 200,
    contentType: 'text/csv; charset=utf-8',
    filename: `chit402-book-${id}.csv`,
    body: await buildBookExportCsv(entries, id, pubBase, coverage),
  };
}
