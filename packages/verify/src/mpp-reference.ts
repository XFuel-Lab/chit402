/**
 * Holder-supplied MPP evidence: a typed settlement reference (x402 v2
 * §5.3.3) for a Tempo `tx_hash` or a Stripe `psp_reference`.
 *
 * Accept-or-hold: a reference is used only when it is already in its
 * canonical form. Nothing is lowercased, padded, stripped, or re-encoded.
 * A value out of form is `malformed`. A type, issuer, scheme, algorithm, or
 * method this verifier does not know is `unknown`. Both are held: neither
 * settled nor failed.
 *
 * A Stripe reference is what the holder declared. It is never checked with
 * the processor, and it never changes a receipt verdict.
 *
 * Problems name the field and the rule only. Submitted values, unlisted
 * field names, and processor references are never put in the report.
 */

import { withOffline } from './offline.js';
import {
  TEMPO_NETWORK,
  tempoDeclaredFieldError,
  verifyTempoPayment,
  type TempoPaymentOutcome,
  type TempoTransfer,
} from './tempo-payment.js';
import { prepareExternalText, strictTextRefuse } from './v13/json-keys.js';

export const MPP_EVIDENCE_SCHEMA = 'chit402.mpp_evidence.v1';
export const MPP_DECLARED_LABEL = 'VERIFIED_DECLARED';
export const MPP_REFERENCE_TYPES = Object.freeze([
  'tx_hash',
  'commitment',
  'clearing_digest',
  'psp_reference',
  'none',
] as const);

export type MppReferenceType = typeof MPP_REFERENCE_TYPES[number];

export interface MppReference {
  type: MppReferenceType;
  value: string | null;
  issuer: string | null;
}

export interface MppHold {
  ok: false;
  grade: 'malformed' | 'unknown';
  reason: string;
  field: string;
  rule: string;
}

export type MppReferenceResult = { ok: true; reference: MppReference } | MppHold;

export interface MppSecondaryReference {
  type: 'psp_reference';
  issuer: string;
  value: string;
  link_basis: 'holder_declared';
}

/** At most one payment, however many references name it. */
export interface MppMovement {
  movement_count: 0 | 1;
  /** The reference that identifies the payment. Null when the holder declared none. */
  counted_by: 'tx_hash' | 'psp_reference' | null;
  reference: MppReference;
  secondary: MppSecondaryReference | null;
}

export type MppResult =
  | 'chain_checked'
  | 'psp_reported'
  | 'mismatch'
  | 'ambiguous_transfer'
  | 'malformed'
  | 'unknown'
  | 'could_not_check';

export interface MppEvidenceReport {
  result: MppResult;
  exit_code: 0 | 1 | 2;
  /** The evidence is neither settled nor failed until the holder corrects it. */
  held: boolean;
  tier: 'chain_checked' | 'psp_reported' | null;
  label: typeof MPP_DECLARED_LABEL | null;
  reason: string | null;
  field: string | null;
  message: string;
  reference_type: MppReferenceType | null;
  issuer: string | null;
  network: string | null;
  tx_hash: string | null;
  movement_count: 0 | 1;
  /** Chain, transaction, and log index. The same payment always has the same key. */
  movement_key: string | null;
  transfer: TempoTransfer | null;
  /** `not_declared` means the holder gave nothing to compare. */
  declared: { payTo: 'match'; amount: 'match' | 'not_declared'; payer: 'match' | 'not_declared' } | null;
  sponsor: { fee_payer: string } | null;
  block_number: string | null;
  finalized_block: string | null;
  secondary_reference: { type: 'psp_reference'; issuer: string; tier: 'psp_reported'; link_basis: 'holder_declared' } | null;
  /** False when a Payment-Receipt header was supplied: it is unsigned. Null when it was not. */
  mpp_receipt_signed: false | null;
}

export interface MppEvidenceInput {
  document: unknown;
  offline?: boolean;
  rpcUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Row = Record<string, unknown>;

const MAX_BYTES = 256 * 1024;
const MAX_HEADER_CHARS = 16 * 1024;
const EVM_TX = /^0x[0-9a-f]{64}$/;
const STRIPE_ISSUER = /^stripe(?:\/[A-Za-z0-9._-]{1,32})?$/;
const STRIPE_REFERENCE = /^pi_[A-Za-z0-9]{8,64}$/;
const AMOUNT = /^[1-9][0-9]{0,77}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** The charge methods whose reference format this verifier knows. */
const METHOD_TYPES: Record<string, MppReferenceType> = {
  tempo: 'tx_hash',
  'tempo/charge': 'tx_hash',
  stripe: 'psp_reference',
  'stripe/charge': 'psp_reference',
};
const QUALIFIERS = ['scheme', 'algorithm', 'issuer'] as const;

const DECLARED_MESSAGE = 'The holder declared this Stripe reference. It was not checked on chain or with the processor.';

const MESSAGES: Record<string, string> = {
  offline: 'The Tempo payment was not checked in offline mode.',
  rpc_timeout: 'The Tempo RPC did not answer in time.',
  rpc_rate_limited: 'The Tempo RPC refused the request: rate limited.',
  rpc_error: 'The Tempo RPC did not give a usable answer.',
  transaction_not_found: 'The Tempo RPC does not have this transaction.',
  finalized_unavailable: 'The Tempo RPC did not name a finalized block.',
  not_finalized: 'The transaction is not in a finalized block yet.',
  log_removed: 'The transaction has a removed log.',
  chain_id_mismatch: 'The RPC is not Tempo mainnet (chain 4217).',
  transaction_reverted: 'The transaction reverted.',
  token_mismatch: 'The transfer is not OUSD.',
  pay_to_mismatch: 'No OUSD transfer goes to the declared payTo.',
  amount_mismatch: 'The transfer amount is not the declared amount.',
  payer_mismatch: 'The transfer sender is not the declared payer.',
  log_index_mismatch: 'The declared log_index is not a transfer in this transaction.',
  ambiguous_transfer: 'More than one OUSD transfer goes to payTo. Name one with log_index.',
  declared_amount_mismatch: 'The declared amounts and the amount on chain do not agree.',
};

function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function own(row: Row, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(row, key);
}

function malformed(field: string, rule: string, reason = 'field_malformed'): MppHold {
  return { ok: false, grade: 'malformed', reason, field, rule };
}

function ungraded(field: string, rule: string, reason: string): MppHold {
  return { ok: false, grade: 'unknown', reason, field, rule };
}

/**
 * Grade one typed reference. `network` scopes `tx_hash`; only Tempo mainnet
 * has a check here, so any other network is unknown.
 */
export function parseMppReference(input: unknown, context: { network?: unknown } = {}): MppReferenceResult {
  if (input == null) return ungraded('reference', 'is missing', 'reference_missing');
  if (!isRow(input)) return malformed('reference', 'must be an object');
  const type = input.type as MppReferenceType;
  if (!MPP_REFERENCE_TYPES.includes(type)) {
    return ungraded('reference.type', 'is missing or not in the closed set', 'reference_type_unknown');
  }
  if (type === 'none') {
    const extra = (['value', ...QUALIFIERS] as const).find((key) => own(input, key));
    if (extra) return malformed(`reference.${extra}`, 'must be absent when type is none');
    return { ok: true, reference: { type, value: null, issuer: null } };
  }
  const value = input.value;
  if (typeof value !== 'string' || value === '') return malformed('reference.value', 'must be a non-empty string');
  if (type === 'commitment') {
    return ungraded('reference.scheme', 'is missing or not recognized', 'reference_scheme_unknown');
  }
  if (type === 'clearing_digest') {
    return ungraded('reference.algorithm', 'is missing or not recognized', 'reference_algorithm_unknown');
  }
  if (type === 'psp_reference') {
    const issuer = input.issuer;
    if (typeof issuer !== 'string' || !STRIPE_ISSUER.test(issuer)) {
      return ungraded('reference.issuer', 'is missing or not recognized', 'reference_issuer_unknown');
    }
    if (!STRIPE_REFERENCE.test(value)) {
      return malformed('reference.value', 'is not a canonical Stripe PaymentIntent id');
    }
    return { ok: true, reference: { type, value, issuer } };
  }
  const network = context.network;
  const evm = network == null || (typeof network === 'string' && network.startsWith('eip155:'));
  if (evm && !EVM_TX.test(value)) {
    return malformed('reference.value', 'must be 0x and 64 lowercase hex characters');
  }
  if (network !== TEMPO_NETWORK) {
    return ungraded('network', `is missing or is not ${TEMPO_NETWORK}`, 'network_unknown');
  }
  return { ok: true, reference: { type, value, issuer: null } };
}

/** The reference type a charge method uses, or null when the method is not a known charge. */
function methodType(row: Row): MppReferenceType | null {
  if (row.intent != null && row.intent !== 'charge') return null;
  return typeof row.method === 'string' && own(METHOD_TYPES, row.method) ? METHOD_TYPES[row.method] : null;
}

/** A session channel id has the same shape as a transaction hash, so the method is graded first. */
function methodHold(row: Row): MppHold | null {
  if (row.method == null && row.intent == null) return null;
  if (row.method == null && row.intent === 'charge') return null;
  const expected = methodType(row);
  if (!expected) return ungraded('method', 'is not a known charge method', 'method_unknown');
  const type = isRow(row.reference) ? row.reference.type : null;
  if ((type === 'tx_hash' || type === 'psp_reference') && type !== expected) {
    return malformed('reference.type', 'does not match the method');
  }
  return null;
}

/** Decode a Payment-Receipt header. It is unsigned, so it can hold evidence but never support it. */
export function decodePaymentReceipt(header: unknown): { ok: true; receipt: Row } | MppHold {
  const field = 'payment_receipt';
  if (typeof header !== 'string' || header.length > MAX_HEADER_CHARS || !BASE64URL.test(header)) {
    return malformed(field, 'must be base64url without padding');
  }
  const bytes = Buffer.from(header, 'base64url');
  if (bytes.toString('base64url') !== header) return malformed(field, 'must be canonical base64url');
  const prepared = prepareExternalText(bytes);
  if (strictTextRefuse(prepared.scan, prepared.utf8Replaced)) return malformed(field, 'must be plain JSON');
  try {
    const receipt = JSON.parse(prepared.text) as unknown;
    if (isRow(receipt)) return { ok: true, receipt };
  } catch {
    // Reported below without the parser message, which quotes the input.
  }
  return malformed(field, 'must be a JSON object');
}

function receiptHold(header: unknown, reference: MppReference): MppHold | null {
  const decoded = decodePaymentReceipt(header);
  if (!decoded.ok) return decoded;
  const { receipt } = decoded;
  const session = (receipt.intent != null && receipt.intent !== 'charge') || own(receipt, 'channelId')
    || (receipt.method != null && !methodType(receipt));
  if (session) return ungraded('payment_receipt.method', 'is not a known charge method', 'method_unknown');
  if (receipt.method != null && methodType(receipt) !== reference.type) {
    return malformed('payment_receipt.method', 'does not match reference.type', 'payment_receipt_method_mismatch');
  }
  if (receipt.status != null && receipt.status !== 'success') {
    return malformed('payment_receipt.status', 'must be success', 'payment_receipt_status_mismatch');
  }
  if (typeof receipt.reference !== 'string' || receipt.reference !== reference.value) {
    return malformed('payment_receipt.reference', 'does not equal reference.value', 'payment_receipt_reference_mismatch');
  }
  return null;
}

/**
 * Reduce an evidence document to one movement. A Tempo `tx_hash` with a
 * secondary `psp_reference` is one payment, counted by its transaction.
 */
export function normalizeMppMovement(document: unknown): { ok: true; movement: MppMovement } | MppHold {
  if (!isRow(document)) return malformed('document', 'must be a JSON object');
  if (document.schema != null && document.schema !== MPP_EVIDENCE_SCHEMA) {
    return ungraded('schema', `is not ${MPP_EVIDENCE_SCHEMA}`, 'schema_unknown');
  }
  const method = methodHold(document);
  if (method) return method;
  const primary = parseMppReference(document.reference, { network: document.network });
  if (!primary.ok) return primary;
  const { reference } = primary;
  let secondary: MppSecondaryReference | null = null;
  if (document.secondary_reference != null) {
    const row = document.secondary_reference;
    if (!isRow(row)) return malformed('secondary_reference', 'must be an object');
    if (reference.type !== 'tx_hash') {
      return malformed('secondary_reference', 'is allowed only beside a tx_hash reference');
    }
    const parsed = parseMppReference(row);
    if (!parsed.ok) return { ...parsed, field: `secondary_${parsed.field}` };
    if (parsed.reference.type !== 'psp_reference') {
      return malformed('secondary_reference.type', 'must be psp_reference');
    }
    if (row.link_basis != null && row.link_basis !== 'holder_declared') {
      return malformed('secondary_reference.link_basis', 'must be holder_declared');
    }
    if (row.amount != null && (typeof row.amount !== 'string' || !AMOUNT.test(row.amount))) {
      return malformed('secondary_reference.amount', 'must be a positive decimal string of atomic units');
    }
    secondary = {
      type: 'psp_reference',
      issuer: parsed.reference.issuer as string,
      value: parsed.reference.value as string,
      link_basis: 'holder_declared',
    };
  }
  if (document.payment_receipt != null) {
    const receipt = receiptHold(document.payment_receipt, reference);
    if (receipt) return receipt;
  }
  return {
    ok: true,
    movement: {
      movement_count: reference.type === 'none' ? 0 : 1,
      counted_by: reference.type === 'tx_hash' || reference.type === 'psp_reference' ? reference.type : null,
      reference,
      secondary,
    },
  };
}

function report(
  result: MppResult,
  exit_code: 0 | 1 | 2,
  message: string,
  extra: Partial<MppEvidenceReport> = {},
): MppEvidenceReport {
  return {
    result,
    exit_code,
    held: false,
    tier: null,
    label: null,
    reason: null,
    field: null,
    message,
    reference_type: null,
    issuer: null,
    network: null,
    tx_hash: null,
    movement_count: 0,
    movement_key: null,
    transfer: null,
    declared: null,
    sponsor: null,
    block_number: null,
    finalized_block: null,
    secondary_reference: null,
    mpp_receipt_signed: null,
    ...extra,
  };
}

/** The report for evidence that is held before any check runs. */
export function mppHoldReport(hold: MppHold): MppEvidenceReport {
  return report(hold.grade, hold.grade === 'malformed' ? 1 : 2, `${hold.field} ${hold.rule}.`, {
    held: true,
    reason: hold.reason,
    field: hold.field,
  });
}

export function parseMppEvidenceText(text: string): { ok: true; document: unknown } | MppHold {
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return malformed('document', 'is too large');
  const prepared = prepareExternalText(text);
  if (strictTextRefuse(prepared.scan, prepared.utf8Replaced)) {
    return malformed('document', 'must be JSON without duplicate names or broken text');
  }
  try {
    return { ok: true, document: JSON.parse(prepared.text) as unknown };
  } catch {
    return malformed('document', 'must be JSON');
  }
}

function tempoReport(
  chain: TempoPaymentOutcome,
  document: Row,
  movement: MppMovement,
  common: Partial<MppEvidenceReport>,
): MppEvidenceReport {
  const seen = { ...common, block_number: chain.block_number, finalized_block: chain.finalized_block };
  const { transfer } = chain;
  if (chain.state === 'malformed') {
    return { ...report('malformed', 1, `${chain.field} is not in canonical form.`, seen), held: true, reason: chain.reason, field: chain.field };
  }
  if (chain.state === 'chain_checked' && transfer) {
    const claimed = isRow(document.secondary_reference) ? document.secondary_reference.amount : null;
    if (claimed == null || claimed === transfer.amount) {
      return report('chain_checked', 0, 'The OUSD transfer is in a finalized Tempo transaction and goes to payTo.', {
        ...seen,
        tier: 'chain_checked',
        movement_count: 1,
        movement_key: `${TEMPO_NETWORK}:${movement.reference.value}:${transfer.log_index}`,
        transfer,
        declared: {
          payTo: 'match',
          amount: document.amount == null ? 'not_declared' : 'match',
          payer: document.payer == null ? 'not_declared' : 'match',
        },
        sponsor: chain.sponsor,
      });
    }
  }
  const amountConflict = chain.state === 'chain_checked'
    || (chain.reason === 'amount_mismatch' && movement.secondary != null);
  const reason = amountConflict ? 'declared_amount_mismatch' : chain.reason as string;
  const result = chain.state === 'chain_checked' ? 'mismatch' : chain.state;
  return report(result, result === 'could_not_check' ? 2 : 1, MESSAGES[reason], {
    ...seen,
    held: amountConflict || result === 'ambiguous_transfer',
    reason,
  });
}

/** Grade one evidence document. Only a Tempo `tx_hash` uses the network. */
export function evaluateMppEvidence(input: MppEvidenceInput): Promise<MppEvidenceReport> {
  return withOffline(input.offline, async () => {
    const normalized = normalizeMppMovement(input.document);
    if (!normalized.ok) return mppHoldReport(normalized);
    const { movement } = normalized;
    const { reference, secondary } = movement;
    const document = input.document as Row;
    const common: Partial<MppEvidenceReport> = {
      reference_type: reference.type,
      issuer: reference.issuer,
      mpp_receipt_signed: document.payment_receipt == null ? null : false,
    };
    if (reference.type === 'none') {
      return report('could_not_check', 2, 'The holder declared that there is no reference to check.', {
        ...common,
        reason: 'reference_none',
      });
    }
    if (reference.type === 'psp_reference') {
      return report('psp_reported', 0, DECLARED_MESSAGE, {
        ...common,
        tier: 'psp_reported',
        label: MPP_DECLARED_LABEL,
        movement_count: 1,
      });
    }
    common.network = TEMPO_NETWORK;
    common.tx_hash = reference.value;
    if (secondary) {
      common.secondary_reference = {
        type: 'psp_reference',
        issuer: secondary.issuer,
        tier: 'psp_reported',
        link_basis: secondary.link_basis,
      };
    }
    const declared = {
      payTo: document.payTo,
      amount: document.amount,
      payer: document.payer,
      asset: document.asset,
      logIndex: document.log_index,
    };
    const field = tempoDeclaredFieldError(declared);
    if (field) return { ...mppHoldReport(malformed(field, 'is missing or not in canonical form')), ...common };
    const second = (document.secondary_reference as Row | undefined)?.amount;
    if (second != null && document.amount != null && second !== document.amount) {
      return report('mismatch', 1, MESSAGES.declared_amount_mismatch, {
        ...common,
        held: true,
        reason: 'declared_amount_mismatch',
      });
    }
    const chain = await verifyTempoPayment({
      txHash: reference.value as string,
      payTo: document.payTo as string,
      amount: document.amount as string | undefined,
      payer: document.payer as string | undefined,
      asset: document.asset as string | undefined,
      logIndex: document.log_index as number | undefined,
      rpcUrl: input.rpcUrl,
      fetchImpl: input.fetchImpl,
      timeoutMs: input.timeoutMs,
    });
    return tempoReport(chain, document, movement, common);
  });
}

/** Plain lines for the CLI. The first names the evidence result, never a receipt headline. */
export function mppEvidenceLines(evidence: MppEvidenceReport): string[] {
  const lines = [`MPP evidence: ${evidence.label ?? evidence.result.toUpperCase()}${evidence.held ? ' (held)' : ''}`];
  lines.push(evidence.message);
  const { transfer } = evidence;
  if (transfer) {
    lines.push(`Transfer: ${transfer.amount} atomic OUSD (${transfer.decimals} decimals) from ${transfer.from} to ${transfer.to}, log ${transfer.log_index}`);
    if (transfer.memo) lines.push(`Memo: ${transfer.memo}`);
  }
  if (evidence.sponsor) lines.push(`Fee payer (sponsor, not the payer): ${evidence.sponsor.fee_payer}`);
  if (evidence.secondary_reference) {
    lines.push('Secondary Stripe reference: declared by the holder, not checked. It is the same payment and is not counted again.');
  }
  if (evidence.mpp_receipt_signed === false) lines.push('Payment-Receipt header: unsigned, used only to look for disagreement.');
  if (evidence.reason) lines.push(`Reason: ${evidence.reason}`);
  return lines;
}
