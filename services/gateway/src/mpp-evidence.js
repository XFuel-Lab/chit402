/**
 * Holder-declared MPP evidence: a Tempo `tx_hash` or a Stripe `psp_reference`.
 *
 * No file I/O and no routes. `CHIT_MPP_ADAPTER_ENABLED` is default-OFF and
 * turns on only for exact `"true"` or `"1"`. Silent on `/health`.
 *
 * Reference grading and the Tempo chain check are the chit402-verify
 * functions, so a book row and `--mpp-evidence` cannot disagree. This module
 * only narrows what they accept and decides which row a submission belongs to.
 *
 * One payment is one row, however many references name it. A row moves out of
 * `declared_amount_mismatch` only when a submission names it in `supersedes`,
 * so repeating a request can never clear a hold.
 *
 * Errors name the field and the rule. Submitted values are never returned.
 */
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  MPP_EVIDENCE_SCHEMA,
  decodePaymentReceipt,
  evaluateMppEvidence,
  normalizeMppMovement,
} from '../../../packages/verify/dist/mpp-reference.js';
import {
  TEMPO_NETWORK,
  TEMPO_OUSD_ADDRESS,
  tempoDeclaredFieldError,
} from '../../../packages/verify/dist/tempo-payment.js';
import { projectBookExport, projectWeeklyBook } from '../../../packages/mcp/shared/book-read.mjs';
import { entryMatchesScope } from './export-coverage.js';

export { mppAdapterEnabled } from './x402-flags.js';
export { MPP_EVIDENCE_SCHEMA };

export const MPP_CHAIN_EVIDENCE = 'mpp_tempo_chain_checked';
export const MPP_UNCHECKED_EVIDENCE = 'mpp_tempo_unchecked';
export const MPP_PSP_EVIDENCE = 'mpp_psp_reported';

const PSP_ISSUER = 'stripe';
const LINK_BASIS = 'holder_declared';
const HELD_AMOUNT = 'declared_amount_mismatch';
const RECEIPT_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ROW_ID = /^mpp_[0-9a-f]{32}$/;
const ATOMIC = /^[1-9][0-9]*$/;
const DOCUMENT_FIELDS = [
  'schema', 'method', 'intent', 'network', 'reference',
  'payTo', 'amount', 'payer', 'asset', 'log_index', 'payment_receipt',
];

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function held(field, rule, reason = 'field_malformed') {
  return { ok: false, status: 400, body: { error: 'mpp_evidence_held', reason, field, rule } };
}

function conflict(field, rule) {
  return { ok: false, status: 409, body: { error: 'mpp_evidence_conflict', field, rule } };
}

function notChecked(reason) {
  return { ok: false, status: 502, body: { error: 'COULD_NOT_CHECK', reason } };
}

export function mppDuplicateNames() {
  return held('document', 'must not repeat a name');
}

function secondaryOf(body) {
  const refs = body.secondary_refs;
  if (refs == null) return { ok: true, reference: body.secondary_reference };
  if (body.secondary_reference != null) return held('secondary_refs', 'must be absent beside secondary_reference');
  if (!Array.isArray(refs) || refs.length > 1) return held('secondary_refs', 'must be an array of at most one reference');
  return { ok: true, reference: refs[0] };
}

function namesSessionChannel(row) {
  return isPlainObject(row) && (row.channelId != null || row.channel_id != null);
}

/**
 * Accept one submission or hold it. The possession fields share the request
 * body, so the evidence document is built from named fields only.
 */
export function parseMppSubmission(body) {
  if (!isPlainObject(body)) return held('document', 'must be a JSON object');
  if (namesSessionChannel(body) || namesSessionChannel(body.reference)) {
    return held('method', 'is not a known charge method', 'method_unknown');
  }
  const secondary = secondaryOf(body);
  if (!secondary.ok) return secondary;
  const document = {};
  for (const key of DOCUMENT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, key)) document[key] = body[key];
  }
  if (secondary.reference != null) document.secondary_reference = secondary.reference;

  const normalized = normalizeMppMovement(document);
  if (!normalized.ok) return held(normalized.field, normalized.rule, normalized.reason);
  const { reference, secondary: linked } = normalized.movement;
  if (reference.type !== 'tx_hash' && reference.type !== 'psp_reference') {
    return held('reference.type', 'must be tx_hash or psp_reference', 'reference_type_unknown');
  }
  if (reference.type === 'psp_reference' && reference.issuer !== PSP_ISSUER) {
    return held('reference.issuer', 'must be stripe', 'reference_issuer_unknown');
  }
  if (linked && linked.issuer !== PSP_ISSUER) {
    return held('secondary_reference.issuer', 'must be stripe', 'reference_issuer_unknown');
  }
  if (document.payment_receipt != null) {
    const decoded = decodePaymentReceipt(document.payment_receipt);
    if (!decoded.ok || decoded.receipt.status !== 'success') {
      return held('payment_receipt.status', 'must be success', 'payment_receipt_status_mismatch');
    }
  }
  if (body.receipt_ref != null && (typeof body.receipt_ref !== 'string' || !RECEIPT_REF.test(body.receipt_ref))) {
    return held('receipt_ref', 'must be a receipt id');
  }
  if (body.supersedes != null && (typeof body.supersedes !== 'string' || !ROW_ID.test(body.supersedes))) {
    return held('supersedes', 'must be a row_id');
  }

  const isTempo = reference.type === 'tx_hash';
  const field = tempoDeclaredFieldError({
    amount: document.amount,
    asset: document.asset,
    ...(isTempo
      ? { payTo: document.payTo, payer: document.payer, logIndex: document.log_index }
      // A psp_reference has no payTo. The verifier requires one, so it gets a valid placeholder.
      : { payTo: TEMPO_OUSD_ADDRESS }),
  });
  if (field) return held(field, 'is missing or not in canonical form');
  const psp = isTempo ? linked?.value ?? null : reference.value;
  if (psp && body.currency != null) {
    return held('currency', 'must be absent: amount is atomic OUSD');
  }
  if (!isTempo) {
    if (document.amount == null) return held('amount', 'is required with a psp_reference: atomic OUSD');
    if (document.asset != null && document.asset.toLowerCase() !== TEMPO_OUSD_ADDRESS) {
      return held('asset', 'must be OUSD');
    }
  }
  const amounts = [document.amount, document.secondary_reference?.amount].filter((value) => value != null);
  return {
    ok: true,
    submission: {
      tx: isTempo ? reference.value : null,
      psp,
      payTo: isTempo ? document.payTo.toLowerCase() : null,
      payer: isTempo && document.payer != null ? document.payer.toLowerCase() : null,
      asset: isTempo && document.asset != null ? document.asset.toLowerCase() : null,
      logIndex: isTempo ? document.log_index ?? null : null,
      amounts: [...new Set(amounts)],
      receiptRef: body.receipt_ref ?? null,
      receiptSupplied: document.payment_receipt != null,
      supersedes: body.supersedes ?? null,
    },
  };
}

/**
 * Check the Tempo transaction. The declared amount is left out on purpose:
 * the verifier returns no transfer on an amount conflict, and a held row must
 * still name its log index and the amount on chain.
 */
export function checkMppSubmission(submission, rpc = {}) {
  return evaluateMppEvidence({
    document: {
      network: TEMPO_NETWORK,
      reference: { type: 'tx_hash', value: submission.tx },
      payTo: submission.payTo,
      ...(submission.payer ? { payer: submission.payer } : {}),
      ...(submission.asset ? { asset: submission.asset } : {}),
      ...(submission.logIndex != null ? { log_index: submission.logIndex } : {}),
    },
    rpcUrl: rpc?.rpcUrl,
    fetchImpl: rpc?.fetchImpl,
    timeoutMs: rpc?.timeoutMs,
  });
}

const stateOf = (row) => row.check?.state ?? null;
const txOf = (row) => (row.reference.type === 'tx_hash' ? row.reference.value : null);
const pspOf = (row) => (row.reference.type === 'psp_reference'
  ? row.reference.value
  : row.secondary_refs?.[0]?.value ?? null);

function secondaryRefs(psp) {
  return psp ? { secondary_refs: [{ type: 'psp_reference', issuer: PSP_ISSUER, value: psp }] } : {};
}

/** Fold journal records into rows. The last record for a row_id wins; a merged row is gone. */
export function foldMppRecords(records) {
  const rows = new Map();
  for (const item of Array.isArray(records) ? records : []) {
    if (!isPlainObject(item) || item.schema !== MPP_EVIDENCE_SCHEMA) continue;
    if (typeof item.row_id !== 'string' || !isPlainObject(item.reference)) continue;
    const { record: _record, merged_row_ids: merged, ...row } = item;
    for (const id of Array.isArray(merged) ? merged : []) rows.delete(id);
    rows.set(row.row_id, row);
  }
  return [...rows.values()];
}

function comparable(row) {
  const { updated_at: _updated, check, ...rest } = row;
  if (!check) return rest;
  return { ...rest, check: { state: check.state, reason: check.reason } };
}

/** The write for `next`, or the stored row when nothing but the check time would change. */
function settle(previous, next, record, now, merged = null) {
  const row = JSON.parse(JSON.stringify(next));
  if (previous && !merged && isDeepStrictEqual(comparable(previous), comparable(row))) {
    return { ok: true, idempotent: true, row: previous };
  }
  if (previous) row.updated_at = now;
  return {
    ok: true,
    idempotent: false,
    row,
    record: { ...row, record, ...(merged ? { merged_row_ids: [merged.row_id] } : {}) },
  };
}

function annotations(submission, ...rows) {
  const receiptRef = submission.receiptRef ?? rows.find((row) => row?.receipt_ref)?.receipt_ref;
  const unsigned = submission.receiptSupplied || rows.some((row) => row?.mpp_receipt_signed === false);
  return {
    ...(receiptRef ? { receipt_ref: receiptRef } : {}),
    ...(unsigned ? { mpp_receipt_signed: false } : {}),
  };
}

function receiptRefConflict(row, submission) {
  return Boolean(row?.receipt_ref && submission.receiptRef && !submission.supersedes
    && row.receipt_ref !== submission.receiptRef);
}

function annotate(row, submission, now) {
  if (receiptRefConflict(row, submission)) return conflict('receipt_ref', 'is already set on this row');
  return settle(row, { ...row, ...annotations(submission, row) }, 'link', now);
}

/** The answer when the row is final: chain-checked, or held until corrected. Null means check again. */
function finalRow(row, submission, now) {
  const psp = pspOf(row);
  if (submission.psp && psp && psp !== submission.psp) {
    return conflict('secondary_reference', 'is not the psp_reference already linked to this transfer');
  }
  if (stateOf(row) === HELD_AMOUNT) return annotate(row, submission, now);
  if (stateOf(row) !== 'chain_checked') return null;
  if (submission.payTo !== row.payTo) return conflict('payTo', 'does not equal the chain-checked row');
  if (submission.payer && submission.payer !== row.payer) return conflict('payer', 'does not equal the chain-checked row');
  if (submission.asset && submission.asset !== row.asset) return conflict('asset', 'does not equal the chain-checked row');
  if (submission.amounts.some((amount) => amount !== row.amount_atomic)) {
    return conflict('amount', 'does not equal the chain-checked row');
  }
  if (!submission.psp || psp) return annotate(row, submission, now);
  if (submission.amounts.length === 0) return held('amount', 'is required with a psp_reference: atomic OUSD');
  if (receiptRefConflict(row, submission)) return conflict('receipt_ref', 'is already set on this row');
  return settle(row, {
    ...row,
    declared: { ...row.declared, amount_atomic: submission.amounts[0] },
    ...secondaryRefs(submission.psp),
    ...annotations(submission, row),
  }, 'link', now);
}

function resolveDeclared(pspRow, submission, now) {
  const [amount] = submission.amounts;
  if (!pspRow) {
    return settle(null, {
      schema: MPP_EVIDENCE_SCHEMA,
      row_id: newRowId(),
      evidence: MPP_PSP_EVIDENCE,
      reference: { type: 'psp_reference', issuer: PSP_ISSUER, value: submission.psp },
      declared: { amount_atomic: amount },
      link_basis: LINK_BASIS,
      ...annotations(submission),
      recorded_at: now,
    }, 'row', now);
  }
  if (submission.supersedes) {
    if (txOf(pspRow)) return conflict('reference', 'must name the tx_hash to correct a linked row');
    return settle(pspRow, {
      ...pspRow,
      declared: { amount_atomic: amount },
      ...annotations(submission, pspRow),
    }, 'correction', now);
  }
  if (amount !== pspRow.declared?.amount_atomic && amount !== pspRow.amount_atomic) {
    return conflict('amount', 'does not equal the amount already declared for this psp_reference');
  }
  return annotate(pspRow, submission, now);
}

function newRowId() {
  return `mpp_${crypto.randomBytes(16).toString('hex')}`;
}

/** The stored row for this transfer: the same log index, or an unresolved row it can complete. */
function findTransferRow(rows, submission, transfer) {
  const same = rows.filter((row) => txOf(row) === submission.tx);
  const logIndex = transfer?.log_index ?? submission.logIndex;
  const exact = logIndex == null ? null : same.find((row) => row.log_index === logIndex);
  if (exact) return exact;
  const open = same.filter((row) => row.log_index == null
    && (row.declared?.log_index == null || row.declared.log_index === logIndex));
  const samePayee = open.filter((row) => row.payTo === submission.payTo);
  return samePayee.find((row) => pspOf(row))
    ?? samePayee[0]
    ?? open.find((row) => stateOf(row) === 'mismatch' && !pspOf(row))
    ?? null;
}

/** An answer without a transfer must not add a second row for a payment that is already chain-checked. */
function checkedElsewhere(rows, submission, outcome, now) {
  const settled = rows.filter((row) => txOf(row) === submission.tx && stateOf(row) === 'chain_checked'
    && (submission.logIndex == null || row.log_index === submission.logIndex));
  if (outcome.result === 'could_not_check') {
    if (submission.supersedes) return notChecked(outcome.reason);
    if (settled.length === 0) return null;
    const [row] = settled;
    const repeat = settled.length === 1 && row.payTo === submission.payTo
      && (!submission.psp || pspOf(row) === submission.psp);
    return repeat ? finalRow(row, submission, now) : notChecked(outcome.reason);
  }
  if (!settled.some((row) => row.payTo === submission.payTo)) return null;
  return outcome.result === 'ambiguous_transfer'
    ? conflict('log_index', 'is required: this transaction already has a chain-checked row')
    : conflict('reference', 'is already chain-checked with other details');
}

function gradeCheck(outcome, psp, amounts, now) {
  const { transfer } = outcome;
  const conflicting = transfer ? amounts.some((amount) => amount !== transfer.amount) : Boolean(psp) && amounts.length > 1;
  let state = outcome.result;
  let { reason } = outcome;
  if (conflicting) {
    state = psp ? HELD_AMOUNT : 'mismatch';
    reason = psp ? HELD_AMOUNT : 'amount_mismatch';
  }
  return { state, reason, finalized_block: outcome.finalized_block, checked_at: now };
}

/**
 * Decide what one submission does to the book. Returns `needs_check` when the
 * answer depends on the chain; call again with the outcome and fresh rows.
 */
export function resolveMppSubmission(rows, submission, outcome = null, now = new Date().toISOString()) {
  const pspRow = submission.psp ? rows.find((row) => pspOf(row) === submission.psp) ?? null : null;
  if (submission.supersedes && (pspRow?.row_id !== submission.supersedes || stateOf(pspRow) === 'chain_checked')) {
    return conflict('supersedes', 'must name the row of this psp_reference, and that row must not be chain_checked');
  }
  if (!submission.tx) return resolveDeclared(pspRow, submission, now);

  if (pspRow && txOf(pspRow) && !submission.supersedes) {
    const otherLog = pspRow.log_index != null && submission.logIndex != null && pspRow.log_index !== submission.logIndex;
    if (txOf(pspRow) !== submission.tx || otherLog) {
      return conflict('secondary_reference', 'is already linked to another transfer');
    }
    const final = finalRow(pspRow, submission, now);
    if (final) return final;
  }
  if (!pspRow && submission.logIndex != null) {
    const named = rows.find((row) => txOf(row) === submission.tx && row.log_index === submission.logIndex);
    const final = named ? finalRow(named, submission, now) : null;
    if (final) return final;
  }
  if (!outcome) return { needs_check: true };

  const { transfer } = outcome;
  if (!transfer) {
    const answer = checkedElsewhere(rows, submission, outcome, now);
    if (answer) return answer;
  }
  const transferRow = findTransferRow(rows.filter((row) => row !== pspRow), submission, transfer);
  if (transferRow && submission.psp && pspOf(transferRow) && pspOf(transferRow) !== submission.psp) {
    return conflict('secondary_reference', 'is not the psp_reference already linked to this transfer');
  }
  if (transferRow && !pspRow) {
    const final = finalRow(transferRow, submission, now);
    if (final) return final;
  }

  const target = pspRow ?? transferRow;
  const merged = pspRow ? transferRow : null;
  if (receiptRefConflict(target, submission)) return conflict('receipt_ref', 'is already set on this row');
  const psp = submission.psp ?? (target ? pspOf(target) : null);
  // The first declared amount for a psp_reference stands until a correction names the row.
  const standing = target && pspOf(target) && !submission.supersedes ? target.declared?.amount_atomic : null;
  const amounts = [...new Set([standing, ...submission.amounts].filter(Boolean))];
  if (psp && amounts.length === 0) return held('amount', 'is required with a psp_reference: atomic OUSD');

  const check = gradeCheck(outcome, psp, amounts, now);
  const kind = submission.supersedes ? 'correction' : (target && txOf(target) === submission.tx ? 'check' : 'link');
  if (check.state === 'could_not_check' && target && txOf(target) === submission.tx) {
    // An RPC that did not answer says nothing new, so the earlier result stays.
    return settle(target, {
      ...target,
      ...(psp ? { declared: { ...target.declared, amount_atomic: amounts[0] } } : {}),
      ...secondaryRefs(psp),
      ...annotations(submission, target, merged),
    }, 'link', now, merged);
  }
  const declared = {
    ...(amounts[0] ? { amount_atomic: amounts[0] } : {}),
    ...(psp && amounts[1] ? { link_amount_atomic: amounts[1] } : {}),
    ...(submission.payer ? { payer: submission.payer } : {}),
    ...(submission.asset ? { asset: submission.asset } : {}),
    ...(submission.logIndex != null ? { log_index: submission.logIndex } : {}),
  };
  return settle(target, {
    schema: MPP_EVIDENCE_SCHEMA,
    row_id: target?.row_id ?? newRowId(),
    evidence: check.state === 'chain_checked' ? MPP_CHAIN_EVIDENCE : MPP_UNCHECKED_EVIDENCE,
    network: TEMPO_NETWORK,
    reference: { type: 'tx_hash', value: submission.tx },
    log_index: transfer?.log_index ?? null,
    asset: transfer?.asset ?? null,
    amount_atomic: transfer?.amount ?? null,
    payer: transfer?.from ?? null,
    payTo: submission.payTo,
    fee_payer: outcome.sponsor?.fee_payer ?? null,
    ...(transfer?.memo ? { memo: transfer.memo } : {}),
    ...(Object.keys(declared).length > 0 ? { declared } : {}),
    ...secondaryRefs(psp),
    link_basis: LINK_BASIS,
    ...annotations(submission, target, merged),
    check,
    recorded_at: target?.recorded_at ?? now,
  }, target ? kind : 'row', now, merged);
}

/**
 * OUSD totals, one count per row. A chain result other than `chain_checked`
 * counts nowhere, except that a linked row the RPC could not check is still
 * the holder's declaration.
 */
export function mppTrustTotals(rows) {
  const total = { chain: { sum: 0n, count: 0 }, declared: { sum: 0n, count: 0 } };
  const add = (bucket, amount) => {
    if (typeof amount !== 'string' || !ATOMIC.test(amount)) return;
    bucket.sum += BigInt(amount);
    bucket.count += 1;
  };
  for (const row of rows) {
    const state = stateOf(row);
    if (row.evidence === MPP_CHAIN_EVIDENCE && state === 'chain_checked') add(total.chain, row.amount_atomic);
    else if (pspOf(row) && (state === null || state === 'could_not_check')) add(total.declared, row.declared?.amount_atomic);
  }
  return {
    chain_checked_tempo_total: { ousd_atomic: total.chain.sum.toString(), count: total.chain.count },
    declared_psp_total: { ousd_atomic: total.declared.sum.toString(), count: total.declared.count },
  };
}

/**
 * Side fields for one possession-gated book read or JSON export. The rows and
 * totals follow the read's own window and filters, taken from its coverage.
 * The ledger totals and `scope` come from the shared book projection. When
 * `scope` is `returned_entries`, the read's limit also bounds these rows. The
 * newest rows stay, as they do in the ledger, and the totals count only them.
 */
export function projectMppBookFields(rows, body) {
  const scope = body.coverage?.scope ?? {};
  const inScope = rows.filter((row) => entryMatchesScope(row, {
    from: scope.from,
    to: scope.to,
    evidence: scope.filters?.evidence,
    intentId: scope.filters?.intent_id,
  }));
  const project = Array.isArray(body.rows) ? projectBookExport : projectWeeklyBook;
  const totals = project(body, {}).totals_by_trust;
  const bounded = totals.scope === 'returned_entries' && Number.isInteger(scope.limit);
  const rowsInRead = bounded ? inScope.slice(Math.max(0, inScope.length - scope.limit)) : inScope;
  return {
    mpp_rows: rowsInRead,
    totals_by_trust: { ...totals, ...mppTrustTotals(rowsInRead) },
  };
}
